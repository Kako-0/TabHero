// Puro: sem DOM nem APIs de áudio. Roda no worklet e em Node (spec 10).
// Estimativa de BPM e fase por autocorrelação do flux, com pente de múltiplos,
// prior log-gaussiano (erro de oitava) e histerese. Só usa o passado.

export interface TempoConfig {
  /** Duração de um quadro do flux (s). */
  frameS: number;
  /** Janela de análise (s). */
  windowS: number;
  /** Mínimo de material desde o início/reset para estimar (s). */
  minS: number;
  /** Intervalo entre recálculos (s). */
  updateS: number;
  minBpm: number;
  maxBpm: number;
  /** Centro do prior log-gaussiano (BPM). Depois de um reset, o prior passa a ser o último BPM. */
  priorBpm: number;
  /** Desvio do prior, em oitavas. */
  priorOctaves: number;
  /** Recálculos seguidos que um BPM diferente (> 4%) precisa vencer para substituir o atual. */
  switchUpdates: number;
}

export interface TempoEstimate {
  bpm: number;
  /** Período da batida (s). */
  period: number;
  /** procTime de uma batida recente (tempo do pico do flux, sem `ANALYZER_OFFSET_S`). */
  beat: number;
  /** Periodicidade do flux no período (≈ 0 ruído, ≈ 1 metrônomo). */
  confidence: number;
}

/** Múltiplos do período somados no pente. */
const COMB = 4;
/** Passo da busca do período (quadros). */
const LAG_STEP = 0.05;
/** Diferença relativa abaixo da qual dois períodos são "o mesmo tempo". */
const SAME_TEMPO = 0.04;
/** Meia-vida do peso das batidas antigas na fase (s). */
const PHASE_HALF_LIFE_S = 2;
/** Passo da busca da fase (quadros). */
const PHASE_STEP = 0.25;

export class TempoTracker {
  private readonly ring: Float64Array;
  private readonly mask: number;
  private readonly windowFrames: number;
  private readonly minFrames: number;
  private readonly updateFrames: number;
  private readonly lagMin: number;
  private readonly lagMax: number;
  private readonly maxAcfLag: number;
  private readonly x: Float64Array;
  private readonly y: Float64Array;
  private readonly acf: Float64Array;
  private readonly phaseScores: Float64Array;

  private n = 0;
  private sinceUpdate = 0;
  private lastTime = 0;
  private prior: number;
  private current: (TempoEstimate & { lag: number }) | null = null;
  private pending: { lag: number; count: number } | null = null;

  constructor(private readonly cfg: TempoConfig) {
    this.windowFrames = Math.round(cfg.windowS / cfg.frameS);
    let size = 1;
    while (size < this.windowFrames) size *= 2;
    this.ring = new Float64Array(size);
    this.mask = size - 1;
    this.minFrames = Math.round(cfg.minS / cfg.frameS);
    this.updateFrames = Math.max(1, Math.round(cfg.updateS / cfg.frameS));
    this.lagMin = 60 / (cfg.maxBpm * cfg.frameS);
    this.lagMax = 60 / (cfg.minBpm * cfg.frameS);
    this.maxAcfLag = Math.min(this.windowFrames - 1, Math.ceil(COMB * this.lagMax) + 2);
    this.x = new Float64Array(this.windowFrames);
    this.y = new Float64Array(this.windowFrames);
    this.acf = new Float64Array(this.maxAcfLag + 1);
    this.phaseScores = new Float64Array(Math.ceil(this.lagMax / PHASE_STEP) + 1);
    this.prior = cfg.priorBpm;
  }

  get estimate(): TempoEstimate | null {
    const c = this.current;
    return c && { bpm: c.bpm, period: c.period, beat: c.beat, confidence: c.confidence };
  }

  /** Descarta o histórico (seek). O último BPM vira o centro do prior. */
  reset(): void {
    if (this.current) this.prior = this.current.bpm;
    this.current = null;
    this.pending = null;
    this.n = 0;
    this.sinceUpdate = 0;
  }

  /** Flux do próximo quadro e o procTime do centro dele. */
  push(flux: number, time: number): void {
    this.ring[this.n & this.mask] = flux;
    this.n++;
    this.lastTime = time;
    if (++this.sinceUpdate >= this.updateFrames && this.n >= this.minFrames) {
      this.sinceUpdate = 0;
      this.update();
    }
  }

  private update(): void {
    const N = Math.min(this.n, this.windowFrames);
    const x = this.x;
    const y = this.y;
    // Flux suavizado (média de 3, centrada), do mais antigo ao mais novo.
    const start = this.n - N;
    for (let i = 0; i < N; i++) {
      const a = this.ring[(start + Math.max(0, i - 1)) & this.mask]!;
      const b = this.ring[(start + i) & this.mask]!;
      const c = this.ring[(start + Math.min(N - 1, i + 1)) & this.mask]!;
      x[i] = (a + b + c) / 3;
    }
    let mean = 0;
    for (let i = 0; i < N; i++) mean += x[i]!;
    mean /= N;
    for (let i = 0; i < N; i++) y[i] = x[i]! - mean;

    // Autocorrelação enviesada (÷N): lags longos pesam menos, o que desempata T × 2T.
    const maxLag = Math.min(this.maxAcfLag, N - 1);
    const r = this.acf;
    for (let lag = 0; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = lag; i < N; i++) s += y[i]! * y[i - lag]!;
      r[lag] = s / N;
    }
    const r0 = r[0]!;
    if (!(r0 > 1e-12)) return; // silêncio: mantém o que havia

    const rAt = (lag: number): number => {
      if (lag >= maxLag) return 0;
      const i = Math.floor(lag);
      const f = lag - i;
      return r[i]! + f * (r[i + 1]! - r[i]!);
    };

    let bestLag = 0;
    let bestScore = 0;
    const sigma = this.cfg.priorOctaves;
    for (let lag = this.lagMin; lag <= this.lagMax; lag += LAG_STEP) {
      // Sem correlação no próprio período não é tempo (evita T/2 vencer só pelos múltiplos pares).
      if (rAt(lag) <= 0) continue;
      let s = 0;
      for (let m = 1; m <= COMB; m++) s += rAt(m * lag);
      if (s <= 0) continue;
      const oct = Math.log2(this.bpmOf(lag) / this.prior) / sigma;
      const score = s * Math.exp(-0.5 * oct * oct);
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }
    if (bestLag === 0) return;

    // Confiança: autocorrelação normalizada (sem o viés) no período.
    const conf = (lag: number) => Math.max(0, Math.min(1, (rAt(lag) * N) / (N - lag) / r0));

    // Histerese: um tempo diferente precisa vencer `switchUpdates` vezes seguidas,
    // a menos que o atual tenha perdido a periodicidade (< metade da do candidato).
    let lag = bestLag;
    const cur = this.current;
    if (cur && Math.abs(bestLag / cur.lag - 1) > SAME_TEMPO) {
      const p = this.pending;
      if (p && Math.abs(bestLag / p.lag - 1) <= SAME_TEMPO) p.count++;
      else this.pending = { lag: bestLag, count: 1 };
      if (this.pending!.count >= this.cfg.switchUpdates || conf(cur.lag) < 0.5 * conf(bestLag))
        this.pending = null;
      else lag = cur.lag;
    } else {
      this.pending = null;
    }

    const confidence = conf(lag);
    const phase = this.phase(x, N, lag);
    this.current = {
      lag,
      bpm: this.bpmOf(lag),
      period: lag * this.cfg.frameS,
      beat: this.lastTime - phase * this.cfg.frameS,
      confidence,
    };
  }

  /** Atraso (quadros) da batida mais recente em relação ao último quadro. */
  private phase(x: Float64Array, N: number, lag: number): number {
    const decay = Math.pow(0.5, (lag * this.cfg.frameS) / PHASE_HALF_LIFE_S);
    const at = (pos: number): number => {
      const i = Math.floor(pos);
      const f = pos - i;
      return i + 1 < N ? x[i]! + f * (x[i + 1]! - x[i]!) : x[i]!;
    };
    const steps = Math.floor(lag / PHASE_STEP);
    let best = 0;
    let bestS = -Infinity;
    const scores = this.phaseScores;
    for (let k = 0; k < steps; k++) {
      const phi = k * PHASE_STEP;
      let s = 0;
      let w = 1;
      for (let pos = N - 1 - phi; pos >= 0; pos -= lag) {
        s += w * at(pos);
        w *= decay;
      }
      scores[k] = s;
      if (s > bestS) {
        bestS = s;
        best = k;
      }
    }
    const sPrev = scores[(best - 1 + steps) % steps]!;
    const sNext = scores[(best + 1) % steps]!;
    const den = sPrev - 2 * bestS + sNext;
    const off = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (sPrev - sNext)) / den)) : 0;
    return (best + off) * PHASE_STEP;
  }

  private bpmOf(lag: number): number {
    return 60 / (lag * this.cfg.frameS);
  }
}

/** Distância (s) de `t` até a subdivisão mais próxima da grade (`subdivisions` por batida). */
export function gridDistance(est: TempoEstimate, t: number, subdivisions: number): number {
  const step = est.period / subdivisions;
  const d = (((t - est.beat) % step) + step) % step;
  return Math.min(d, step - d);
}

export interface GridFilterConfig {
  minConfidence: number;
  subdivisions: number;
  /** Distância da grade acima da qual a nota está "fora do tempo" (s). */
  tolS: number;
  /** Nota fraca: strength < weakRatio · quartil superior das strengths recentes. */
  weakRatio: number;
}

/** Onsets recentes usados como referência de "forte". */
const STRENGTH_HISTORY = 16;
/** Mínimo de onsets no histórico para o filtro agir. */
const STRENGTH_MIN_HISTORY = 8;

/**
 * Descarta onsets fracos fora da grade. "Fraco" é relativo: o `strength` do onset
 * depende do threshold adaptativo, não do volume, então compara com os onsets recentes.
 */
export class GridFilter {
  private readonly hist = new Float64Array(STRENGTH_HISTORY);
  private readonly sorted = new Float64Array(STRENGTH_HISTORY);
  private count = 0;

  constructor(private readonly cfg: GridFilterConfig) {}

  reset(): void {
    this.count = 0;
  }

  /** Registra o onset e devolve true se ele deve ser descartado. */
  reject(est: TempoEstimate | null, tPeak: number, strength: number): boolean {
    const ref = this.upperQuartile();
    this.hist[this.count % STRENGTH_HISTORY] = strength;
    this.count++;
    if (!est || est.confidence < this.cfg.minConfidence || ref === null) return false;
    if (strength >= this.cfg.weakRatio * ref) return false;
    return gridDistance(est, tPeak, this.cfg.subdivisions) > this.cfg.tolS;
  }

  private upperQuartile(): number | null {
    const n = Math.min(this.count, STRENGTH_HISTORY);
    if (n < STRENGTH_MIN_HISTORY) return null;
    const s = this.sorted.subarray(0, n);
    s.set(this.hist.subarray(0, n));
    s.sort();
    return s[Math.floor(0.75 * (n - 1))]!;
  }
}
