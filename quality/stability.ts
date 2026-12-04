// Estabilidade do analisador (spec 08): a mesma música, tocada em condições
// diferentes (volume, ponto de início, seek, bloco, ruído), deve gerar as mesmas
// notas nas mesmas pistas. Não precisa de anotação: compara cada variação com a
// rodada de referência (do início, ganho 1, blocos de 128).
import { createStreamAnalyzer, type AnalyzerConfig } from "@/analysis/streamAnalyzer";
import { CONFIG } from "@/shared/config";
import type { AnalyzerMsg, Lane } from "@/shared/types";

/** Nota no tempo da música (s), não no procTime. */
export interface SongNote {
  t: number;
  lane: Lane;
  /** Índice do trecho (`Segment`) em que a nota saiu. */
  seg: number;
}

/** Trecho tocado sem interrupção; entre trechos há `reset` (seek). */
export interface Segment {
  /** Início e fim no tempo da música (s). */
  from: number;
  to: number;
  /** Ganho em função do tempo da música (aplicado por bloco, como o `video.volume`). */
  gain?: (songT: number) => number;
}

export interface PlayOptions {
  segments: Segment[];
  blockSize?: number;
  /** Ruído branco somado na entrada, em dBFS RMS (determinístico). */
  noiseDbfs?: number;
  cfg?: AnalyzerConfig;
}

/** Toca o sinal pelo `streamAnalyzer`, como o worklet, e devolve as notas no tempo da música. */
export function play(signal: Float32Array, sr: number, opts: PlayOptions): SongNote[] {
  const block = opts.blockSize ?? 128;
  const a = createStreamAnalyzer(sr, opts.cfg ?? CONFIG);
  const noise = opts.noiseDbfs === undefined ? null : noiseGen(10 ** (opts.noiseDbfs / 20));
  const buf = new Float32Array(block);
  const notes: SongNote[] = [];
  // procTime contínuo (o AudioContext não para no seek); cada trecho guarda seu início.
  const starts: { proc: number; seg: Segment; k: number }[] = [];
  let proc = 1; // procTime arbitrário, diferente de 0, como no navegador

  const collect = (msgs: AnalyzerMsg[]) => {
    for (const m of msgs) {
      if (m.type !== "note") continue;
      let s = starts[0]!;
      for (const x of starts) if (x.proc <= m.t) s = x;
      notes.push({ t: m.t - s.proc + s.seg.from, lane: m.lane, seg: s.k });
    }
  };

  opts.segments.forEach((seg, k) => {
    if (k > 0) collect(a.reset(proc));
    starts.push({ proc, seg, k });
    const i0 = Math.round(seg.from * sr);
    const i1 = Math.min(signal.length, Math.round(seg.to * sr));
    for (let i = i0; i + block <= i1; i += block) {
      const g = seg.gain ? seg.gain(i / sr) : 1;
      for (let j = 0; j < block; j++) buf[j] = signal[i + j]! * g + (noise ? noise() : 0);
      collect(a.push(buf, proc));
      proc += block / sr;
    }
  });
  return notes;
}

/** Ruído uniforme com o RMS pedido (LCG, reprodutível). */
function noiseGen(rmsLevel: number): () => number {
  let s = 12345;
  const amp = rmsLevel * Math.sqrt(3);
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 2 ** 32 - 0.5) * 2 * amp;
  };
}

export interface Match {
  a: number;
  b: number;
}

/**
 * Casamento 1-para-1 por tempo, dentro de `tol` (s): os pares mais próximos primeiro
 * (equivalente prático ao `mir_eval.onset`). Os arrays devem estar ordenados por `t`.
 */
export function matchByTime(a: { t: number }[], b: { t: number }[], tol: number): Match[] {
  const cand: { a: number; b: number; d: number }[] = [];
  let lo = 0;
  for (let i = 0; i < a.length; i++) {
    const t = a[i]!.t;
    while (lo < b.length && b[lo]!.t < t - tol) lo++;
    for (let j = lo; j < b.length && b[j]!.t <= t + tol; j++)
      cand.push({ a: i, b: j, d: Math.abs(b[j]!.t - t) });
  }
  cand.sort((x, y) => x.d - y.d || x.a - y.a || x.b - y.b);
  const usedA = new Uint8Array(a.length);
  const usedB = new Uint8Array(b.length);
  const out: Match[] = [];
  for (const c of cand) {
    if (usedA[c.a] || usedB[c.b]) continue;
    usedA[c.a] = usedB[c.b] = 1;
    out.push({ a: c.a, b: c.b });
  }
  return out.sort((x, y) => x.a - y.a);
}

export interface Comparison {
  /** Notas na janela comparada. */
  ref: number;
  test: number;
  matched: number;
  /** Casamentos com a mesma pista. */
  sameLane: number;
  /** Idem, só depois de `lateFrom` (histórico de pistas já reaquecido). */
  matchedLate: number;
  sameLaneLate: number;
  /** Soma de |Δt| dos pares (s), para o erro médio. */
  sumAbsDt: number;
}

/** Compara as notas de `test` com `ref` em [from, to) do tempo da música. */
export function compareRuns(
  ref: SongNote[],
  test: SongNote[],
  window: { from: number; to: number; lateFrom: number; tol?: number },
): Comparison {
  const inWin = (n: SongNote) => n.t >= window.from && n.t < window.to;
  const r = ref.filter(inWin);
  const x = test.filter(inWin);
  const m = matchByTime(r, x, window.tol ?? 0.03);
  const c: Comparison = {
    ref: r.length,
    test: x.length,
    matched: m.length,
    sameLane: 0,
    matchedLate: 0,
    sameLaneLate: 0,
    sumAbsDt: 0,
  };
  for (const p of m) {
    const same = r[p.a]!.lane === x[p.b]!.lane;
    if (same) c.sameLane++;
    if (r[p.a]!.t >= window.lateFrom) {
      c.matchedLate++;
      if (same) c.sameLaneLate++;
    }
    c.sumAbsDt += Math.abs(r[p.a]!.t - x[p.b]!.t);
  }
  return c;
}

export const emptyComparison = (): Comparison => ({
  ref: 0,
  test: 0,
  matched: 0,
  sameLane: 0,
  matchedLate: 0,
  sameLaneLate: 0,
  sumAbsDt: 0,
});

export function addComparison(acc: Comparison, c: Comparison): Comparison {
  for (const k of Object.keys(acc) as (keyof Comparison)[]) acc[k] += c[k];
  return acc;
}

export interface Rates {
  /** F1 das notas (mesmo tempo, ±30ms), ignorando a pista. */
  f1: number;
  /** Fração dos pares casados na mesma pista. */
  lane: number;
  /** Idem, depois do reaquecimento do histórico de pistas. */
  laneLate: number;
  /** Erro médio de tempo dos pares (ms). */
  dtMs: number;
}

export function rates(c: Comparison): Rates {
  const div = (a: number, b: number) => (b > 0 ? a / b : NaN);
  return {
    f1: c.ref + c.test === 0 ? 1 : (2 * c.matched) / (c.ref + c.test),
    lane: div(c.sameLane, c.matched),
    laneLate: div(c.sameLaneLate, c.matchedLate),
    dtMs: div(c.sumAbsDt, c.matched) * 1000,
  };
}

export interface Perturbation {
  id: string;
  desc: string;
  opts(dur: number): Omit<PlayOptions, "cfg">;
  /** Tempo da música a partir do qual a variação é comparada (s). */
  compareFrom(dur: number): number;
}

const BLANK = CONFIG.BLANK_AFTER_RESET_S;
/** Ponto de início/seek: 30s e 60s, ou ¼ e ½ da faixa se ela for curta. */
const startAt = (dur: number) => Math.min(30, dur * 0.25);
const seekFrom = (dur: number) => Math.min(60, dur * 0.5);
const whole = (dur: number, gain?: Segment["gain"]): Segment[] => [{ from: 0, to: dur, gain }];

export const PERTURBATIONS: Perturbation[] = [
  {
    id: "bloco-512",
    desc: "blocos de 512 amostras em vez de 128",
    opts: (d) => ({ segments: whole(d), blockSize: 512 }),
    compareFrom: () => BLANK,
  },
  {
    id: "ganho-6dB",
    desc: "volume do vídeo em 50%",
    opts: (d) => ({ segments: whole(d, () => 0.5) }),
    compareFrom: () => BLANK,
  },
  {
    id: "ganho-20dB",
    desc: "volume do vídeo em 10%",
    opts: (d) => ({ segments: whole(d, () => 0.1) }),
    compareFrom: () => BLANK,
  },
  {
    id: "volume-meio",
    desc: "volume cai para 25% na metade da faixa",
    opts: (d) => ({ segments: whole(d, (t) => (t < d / 2 ? 1 : 0.25)) }),
    compareFrom: (d) => d / 2,
  },
  {
    id: "ruido-60dB",
    desc: "ruído branco a −60 dBFS (sensibilidade a diferenças mínimas, ex.: codec)",
    opts: (d) => ({ segments: whole(d), noiseDbfs: -60 }),
    compareFrom: () => BLANK,
  },
  {
    id: "inicio",
    desc: "partida começa em 0:30 (ou ¼ da faixa)",
    opts: (d) => ({ segments: [{ from: startAt(d), to: d }] }),
    compareFrom: (d) => startAt(d) + BLANK,
  },
  {
    id: "seek-volta",
    desc: "toca até 1:00 (ou ½), seek para 0:30 (ou ¼) e segue",
    opts: (d) => ({
      segments: [
        { from: 0, to: seekFrom(d) },
        { from: startAt(d), to: d },
      ],
    }),
    compareFrom: (d) => startAt(d) + BLANK,
  },
];

/** Metas iniciais (spec 08); a suíte calibra. */
export const STABILITY_GOALS = { f1: 0.95, lane: 0.9 } as const;

export interface TrackStability {
  dur: number;
  refNotes: number;
  byPerturbation: Record<string, Comparison>;
}

/** Roda a referência e todas as variações numa faixa. */
export function evaluateStability(
  signal: Float32Array,
  sr: number,
  cfg: AnalyzerConfig = CONFIG,
  perturbations: Perturbation[] = PERTURBATIONS,
): TrackStability {
  const dur = signal.length / sr;
  const ref = play(signal, sr, { segments: whole(dur), cfg });
  // Fim da janela: 1s antes do fim (a última nota pode não ter sido decidida).
  const to = dur - 1;
  const byPerturbation: Record<string, Comparison> = {};
  for (const p of perturbations) {
    const opts = p.opts(dur);
    // Só o último trecho é comparado (num seek para trás, o primeiro cobre a mesma parte).
    const last = opts.segments.length - 1;
    const test = play(signal, sr, { ...opts, cfg }).filter((n) => n.seg === last);
    const from = p.compareFrom(dur);
    byPerturbation[p.id] = compareRuns(ref, test, {
      from,
      to,
      lateFrom: from + cfg.LANE_WINDOW_S,
    });
  }
  return { dur, refNotes: ref.length, byPerturbation };
}

/** Meta inicial (spec 11): o mesmo trecho, tocado de novo, sai nas mesmas pistas. */
export const REPETITION_GOAL = { lane: 0.9 } as const;

export interface TrackRepetition {
  /** Trecho repetido [from, to) no tempo da música (s). */
  from: number;
  to: number;
  /** Com a memória de repetição (spec 11). */
  withMemory: Comparison;
  /** Sem ela (`REPEAT_MIN_SIMILARITY = Infinity`): só os quartis de pista. */
  withoutMemory: Comparison;
}

/** Aquecimento depois da emenda: contexto da memória + algumas batidas (s). */
const REPEAT_WARMUP_S = 4;

/**
 * Consistência na repetição (spec 11): toca a faixa até `to` e emenda de novo o trecho
 * [from, to), sem seek. As notas da 2ª passada são comparadas com as da 1ª, no mesmo
 * tempo da música. Mede "o refrão 2 sai igual ao refrão 1" sem anotação.
 */
export function evaluateRepetition(
  signal: Float32Array,
  sr: number,
  cfg: AnalyzerConfig = CONFIG,
): TrackRepetition | null {
  const dur = signal.length / sr;
  // Trecho de 20s no meio da faixa (ou a metade final, se curta).
  const len = Math.min(20, dur / 2);
  if (len < REPEAT_WARMUP_S + 4) return null;
  const from = Math.max(0, dur / 2 - len / 2);
  const to = from + len;
  const i0 = Math.round(from * sr);
  const i1 = Math.round(to * sr);
  const spliced = new Float32Array(i1 + (i1 - i0));
  spliced.set(signal.subarray(0, i1));
  spliced.set(signal.subarray(i0, i1), i1);
  const shift = (i1 - i0) / sr;

  const run = (c: AnalyzerConfig) => {
    const notes = play(spliced, sr, { segments: [{ from: 0, to: spliced.length / sr }], cfg: c });
    const first = notes.filter((n) => n.t < to);
    const second = notes.filter((n) => n.t >= to).map((n) => ({ ...n, t: n.t - shift }));
    const win = { from: from + REPEAT_WARMUP_S, to: to - 1, lateFrom: from + REPEAT_WARMUP_S };
    return compareRuns(first, second, win);
  };
  return {
    from,
    to,
    withMemory: run(cfg),
    withoutMemory: run({ ...cfg, REPEAT_MIN_SIMILARITY: Infinity }),
  };
}
