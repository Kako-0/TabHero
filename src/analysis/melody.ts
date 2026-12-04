// Puro: sem DOM nem APIs de áudio. Roda no worklet e em Node (spec 11).
// Altura predominante por saliência harmônica (funciona em mix polifônico, ao contrário
// do MPM) e pista pelo contorno melódico.
import type { Lane } from "@/shared/types";

export interface SalienceConfig {
  minMidi: number;
  maxMidi: number;
  /** Passo entre candidatos (semitons). */
  stepSemitones: number;
  /** Harmônicos acima disso não contam (Hz). */
  maxHz: number;
  harmonics: number;
  /** Peso do harmônico h = decay^(h−1). */
  decay: number;
  /** Raio (bins) da média local subtraída no branqueamento. */
  whitenBins: number;
}

export const DEFAULT_SALIENCE: SalienceConfig = {
  minMidi: 40, // E2, 82 Hz: abaixo disso o bumbo domina e a resolução da FFT não separa semitons
  maxMidi: 112, // E8, 5,3 kHz
  stepSemitones: 1 / 3,
  maxHz: 5500,
  harmonics: 10,
  decay: 0.84,
  whitenBins: 6,
};

export interface Salience {
  /** Altura predominante (MIDI, fracionário). */
  pitch: number;
  /** Saliência do melhor candidato ÷ média dos candidatos: ≈ 1 ruído/percussão, alto = tonal. */
  tonality: number;
}

/** Pico mínimo na fundamental, relativo ao maior pico do espectro branqueado. */
const FUNDAMENTAL_MIN = 0.25;
/** Harmônico "presente": pico ≥ isso × maior pico. */
const PRESENT_MIN = 0.1;
/** Harmônicos presentes mínimos para a altura contar como tonal. */
const MIN_HARMONICS = 2;

const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

export class PitchSalience {
  private readonly count: number;
  private readonly offsets: Int32Array;
  private readonly bins: Int32Array;
  private readonly weights: Float64Array;
  private readonly kMax: number;
  private readonly logMag: Float64Array;
  private readonly prefix: Float64Array;
  private readonly white: Float64Array;
  private readonly scores: Float64Array;

  constructor(
    sampleRate: number,
    fftSize: number,
    private readonly cfg: SalienceConfig = DEFAULT_SALIENCE,
  ) {
    const binHz = sampleRate / fftSize;
    const nyquistBin = fftSize / 2;
    this.kMax = Math.min(nyquistBin - 1, Math.ceil(cfg.maxHz / binHz) + 1);
    this.count = Math.floor((cfg.maxMidi - cfg.minMidi) / cfg.stepSemitones) + 1;
    const bins: number[] = [];
    const weights: number[] = [];
    this.offsets = new Int32Array(this.count + 1);
    for (let c = 0; c < this.count; c++) {
      const f0 = midiToHz(cfg.minMidi + c * cfg.stepSemitones);
      for (let h = 1; h <= cfg.harmonics && h * f0 <= cfg.maxHz; h++) {
        bins.push(Math.max(1, Math.min(this.kMax - 1, Math.round((h * f0) / binHz))));
        weights.push(Math.pow(cfg.decay, h - 1));
      }
      this.offsets[c + 1] = bins.length;
    }
    this.bins = Int32Array.from(bins);
    this.weights = Float64Array.from(weights);
    this.logMag = new Float64Array(this.kMax + 1);
    this.prefix = new Float64Array(this.kMax + 2);
    this.white = new Float64Array(this.kMax + 1);
    this.scores = new Float64Array(this.count);
  }

  detect(mag: Float64Array): Salience {
    const K = this.kMax;
    const L = this.logMag;
    const P = this.prefix;
    const W = this.white;
    const r = this.cfg.whitenBins;
    P[0] = 0;
    for (let k = 0; k <= K; k++) {
      L[k] = Math.log(1 + 10 * mag[k]!);
      P[k + 1] = P[k]! + L[k]!;
    }
    // Branqueamento: só os picos acima da média local contam (ruído e ataques largos somem).
    for (let k = 0; k <= K; k++) {
      const a = Math.max(0, k - r);
      const b = Math.min(K, k + r);
      const mean = (P[b + 1]! - P[a]!) / (b - a + 1);
      W[k] = Math.max(0, L[k]! - mean);
    }

    let wMax = 0;
    for (let k = 0; k <= K; k++) if (W[k]! > wMax) wMax = W[k]!;
    const fundMin = FUNDAMENTAL_MIN * wMax;
    const presentMin = PRESENT_MIN * wMax;

    let best = 0;
    let bestS = 0;
    let bestPresent = 0;
    let sum = 0;
    const S = this.scores;
    for (let c = 0; c < this.count; c++) {
      let s = 0;
      const b0 = this.bins[this.offsets[c]!]!;
      // Sem pico na própria fundamental não é candidato: evita que um grave vença só
      // somando harmônicos (ex.: 905 Hz pelo 5º harmônico de um tom de 4,5 kHz).
      const fundamental = Math.max(W[b0 - 1]!, W[b0]!, W[b0 + 1]!) >= fundMin;
      let present = 0;
      for (let j = this.offsets[c]!; j < this.offsets[c + 1]!; j++) {
        const b = this.bins[j]!;
        const v = Math.max(W[b - 1]!, W[b]!, W[b + 1]!);
        s += this.weights[j]! * v;
        if (v >= presentMin) present++;
      }
      // Harmonicidade: uma nota de instrumento (vários harmônicos) vence uma senoide
      // mais alta e isolada (ex.: a varredura de um bumbo a ~150 Hz).
      s *= Math.sqrt(Math.max(1, present));
      S[c] = s;
      sum += s;
      if (fundamental && s > bestS) {
        bestS = s;
        best = c;
        bestPresent = present;
      }
    }
    const mean = sum / this.count;
    // Máximo na borda: a altura real está fora da faixa (ex.: bumbo abaixo de E2).
    if (!(bestS > 1e-9) || best === 0 || best === this.count - 1) return { pitch: 0, tonality: 0 };
    const a = best > 0 ? S[best - 1]! : bestS;
    const c = best + 1 < this.count ? S[best + 1]! : bestS;
    const den = a - 2 * bestS + c;
    const off = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
    const pitch = this.cfg.minMidi + (best + off) * this.cfg.stepSemitones;
    // Nota de instrumento tem harmônicos; uma senoide isolada (bumbo, sub) não é melodia.
    if (bestPresent < MIN_HARMONICS) return { pitch, tonality: 0 };
    return { pitch, tonality: bestS / (mean + 1e-9) };
  }
}

export interface ContourConfig {
  /** Janela do histórico de alturas (s). */
  windowS: number;
  /** Nota tonal anterior mais antiga que isso não define o contorno (s). */
  maxGapS: number;
  /** Diferença (semitons) abaixo da qual duas alturas são "a mesma nota". */
  sameSemitones: number;
}

/** Limites fixos (MIDI) enquanto o histórico tem menos de `MIN_HISTORY` alturas: G3, E4, C5. */
const FIXED_LIMITS = [55, 64, 72];
/** Intervalo até o qual a pista anda no máximo 1 (grau conjunto: até um tom, com folga de ½ semitom da medida). */
const STEP_SEMITONES = 2.5;
/** Intervalo até o qual a pista anda no máximo 2 (até uma quarta, idem). */
const LEAP_SEMITONES = 5.5;
const MIN_HISTORY = 8;

/**
 * Altura → pista: quartis das alturas recentes (a mesma região da melodia cai nas
 * mesmas teclas), com o contorno garantido em relação à nota tonal anterior
 * (subiu → não fica à esquerda; desceu → não fica à direita; mesma nota → mesma pista).
 * As alturas são arredondadas ao semitom: sem isso, uma nota exatamente no limite de um
 * quartil mudava de pista por centésimos de semitom (ruído da medida).
 */
export class ContourLanes {
  private readonly hist: { t: number; p: number }[] = [];
  private readonly sorted: number[] = [];
  private readonly limits = [0, 0, 0];
  private prev: { t: number; p: number; lane: Lane } | null = null;

  constructor(private readonly cfg: ContourConfig) {}

  reset(): void {
    this.hist.length = 0;
    this.prev = null;
  }

  /**
   * Pista da nota tonal de altura `pitch` (MIDI) em `t`; põe a altura no histórico.
   * `pool`: alturas que definem os quartis no lugar do histórico (a ocorrência anterior
   * de um trecho repetido, spec 11).
   */
  assign(t: number, pitch: number, pool?: readonly number[]): { lane: Lane; alt: Lane } {
    const p = Math.round(pitch);
    while (this.hist.length > 0 && this.hist[0]!.t < t - this.cfg.windowS) this.hist.shift();
    let limits = FIXED_LIMITS;
    this.sorted.length = 0;
    if (pool && pool.length >= MIN_HISTORY) for (const q of pool) this.sorted.push(Math.round(q));
    else if (this.hist.length >= MIN_HISTORY) for (const h of this.hist) this.sorted.push(h.p);
    if (this.sorted.length > 0) {
      this.sorted.sort((a, b) => a - b);
      for (let q = 0; q < 3; q++) this.limits[q] = quantile(this.sorted, (q + 1) / 4);
      limits = this.limits;
    }
    this.hist.push({ t, p });

    let lane = 0;
    while (lane < 3 && p > limits[lane]!) lane++;

    lane = this.constrain(t, p, lane as Lane);

    let alt: number;
    if (lane === 0) alt = 1;
    else if (lane === 3) alt = 2;
    else alt = p - limits[lane - 1]! < limits[lane]! - p ? lane - 1 : lane + 1;
    return { lane: lane as Lane, alt: alt as Lane };
  }

  /**
   * Aplica o contorno em relação à nota tonal anterior: subiu → à direita dela,
   * desceu → à esquerda, mesma nota → mesma pista (saturando nas bordas).
   */
  constrain(t: number, pitch: number, lane: Lane): Lane {
    const p = Math.round(pitch);
    const prev = this.prev;
    if (!prev || t - prev.t > this.cfg.maxGapS) return lane;
    const d = p - prev.p;
    if (Math.abs(d) < this.cfg.sameSemitones) return prev.lane;
    if (d > 0 && lane <= prev.lane) return Math.min(3, prev.lane + 1) as Lane;
    if (d < 0 && lane >= prev.lane) return Math.max(0, prev.lane - 1) as Lane;
    // Salto de pista proporcional ao intervalo: um semitom não atravessa o braço.
    const ad = Math.abs(d);
    const maxStep = ad <= STEP_SEMITONES ? 1 : ad <= LEAP_SEMITONES ? 2 : 3;
    return Math.max(prev.lane - maxStep, Math.min(prev.lane + maxStep, lane)) as Lane;
  }

  /** Registra a pista final de uma nota tonal emitida (referência do contorno). */
  noteEmitted(t: number, pitch: number, lane: Lane): void {
    this.prev = { t, p: Math.round(pitch), lane };
  }
}

function quantile(sorted: number[], q: number): number {
  const p = (sorted.length - 1) * q;
  const i = Math.floor(p);
  const f = p - i;
  return i + 1 < sorted.length ? sorted[i]! + f * (sorted[i + 1]! - sorted[i]!) : sorted[i]!;
}
