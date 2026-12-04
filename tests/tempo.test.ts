import { describe, expect, it } from "vitest";
import {
  createStreamAnalyzer,
  type AnalyzerConfig,
  type StreamAnalyzer,
} from "@/analysis/streamAnalyzer";
import { GridFilter, gridDistance, TempoTracker, type TempoEstimate } from "@/analysis/tempo";
import { CONFIG } from "@/shared/config";
import type { AnalyzerMsg } from "@/shared/types";

const SR = 48000;
const BLOCK = 128;
const HOP_S = CONFIG.HOP / CONFIG.ANALYSIS_SR;
type Note = Extract<AnalyzerMsg, { type: "note" }>;

/** Acc1 do MIREX: erro relativo ≤ 4%. */
const acc1 = (bpm: number, ref: number) => Math.abs(bpm / ref - 1) <= 0.04;
/** Acc2: Acc1 aceitando ×2, ×½, ×3, ×⅓. */
const acc2 = (bpm: number, ref: number) => [1, 2, 0.5, 3, 1 / 3].some((f) => acc1(bpm, ref * f));

function clickAt(x: Float32Array, t: number, amp = 0.8): void {
  const i = Math.round(t * SR);
  for (let j = 0; j < 48 && i + j < x.length; j++)
    x[i + j]! += (j % 2 ? -1 : 1) * amp * Math.exp(-j / 12);
}

function metronome(seconds: number, bpm: number, start = 0.25) {
  const x = new Float32Array(Math.round(seconds * SR));
  const times: number[] = [];
  for (let t = start; t < seconds - 0.05; t += 60 / bpm) {
    clickAt(x, t);
    times.push(t);
  }
  return { x, times };
}

/** Roda em blocos de 128; `at(t)` é chamado a cada bloco com o tempo e o analisador. */
function run(
  x: Float32Array,
  opts: { cfg?: AnalyzerConfig; at?: (t: number, a: StreamAnalyzer) => void } = {},
) {
  const a = createStreamAnalyzer(SR, opts.cfg ?? CONFIG);
  const notes: Note[] = [];
  for (let s = 0; s + BLOCK <= x.length; s += BLOCK) {
    opts.at?.(s / SR, a);
    for (const m of a.push(x.subarray(s, s + BLOCK), s / SR)) if (m.type === "note") notes.push(m);
  }
  return { a, notes };
}

/** Tempo da batida no "tempo do flux" (a fase não inclui o ANALYZER_OFFSET_S). */
const fluxTime = (t: number) => t + CONFIG.ANALYZER_OFFSET_S;

describe("TempoTracker (unitário, flux sintético)", () => {
  const cfg = {
    frameS: HOP_S,
    windowS: CONFIG.TEMPO_WINDOW_S,
    minS: CONFIG.TEMPO_MIN_S,
    updateS: CONFIG.TEMPO_UPDATE_S,
    minBpm: CONFIG.TEMPO_MIN_BPM,
    maxBpm: CONFIG.TEMPO_MAX_BPM,
    priorBpm: CONFIG.TEMPO_PRIOR_BPM,
    priorOctaves: CONFIG.TEMPO_PRIOR_OCTAVES,
    switchUpdates: CONFIG.TEMPO_SWITCH_UPDATES,
  };

  /** Impulsos de flux (com um pouco de ruído) nas batidas; devolve o tempo das batidas. */
  function feed(tr: TempoTracker, seconds: number, bpm: number, t0 = 0): number[] {
    const n = Math.round(seconds / HOP_S);
    const beats: number[] = [];
    let s = 1;
    for (let k = 0; k < n; k++) {
      const t = t0 + k * HOP_S;
      const phase = (t * bpm) / 60;
      const near = Math.abs(phase - Math.round(phase)) * (60 / bpm) < HOP_S / 2;
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      if (near) beats.push(t);
      tr.push((near ? 10 : 0) + (s / 2 ** 32) * 0.5, t);
    }
    return beats;
  }

  it("sem material suficiente: null", () => {
    const tr = new TempoTracker(cfg);
    feed(tr, CONFIG.TEMPO_MIN_S - 0.5, 120);
    expect(tr.estimate).toBeNull();
  });

  it.each([60, 75, 96, 120, 140, 165])("%d BPM: Acc1 e fase ≤ 1 quadro", (bpm) => {
    const tr = new TempoTracker(cfg);
    const beats = feed(tr, 10, bpm);
    const e = tr.estimate!;
    expect(acc1(e.bpm, bpm)).toBe(true);
    // As batidas caem no quadro mais próximo: até ½ quadro de erro na entrada.
    for (const t of beats.slice(-4)) expect(gridDistance(e, t, 1)).toBeLessThanOrEqual(HOP_S);
    expect(e.confidence).toBeGreaterThan(0.8);
  });

  it("reset: descarta o histórico e o último BPM vira o prior", () => {
    const tr = new TempoTracker(cfg);
    feed(tr, 10, 90);
    tr.reset();
    expect(tr.estimate).toBeNull();
    // 180 BPM é ambíguo com 90; sem prior, o rastreador novo escolhe por conta própria.
    feed(tr, 10, 180, 20);
    expect(tr.estimate!.bpm).toBeCloseTo(90, 0);
  });
});

describe("tempo no streamAnalyzer (sintéticos, spec 10)", () => {
  it.each([60, 70, 90, 120, 150, 174])("metrônomo a %d BPM: Acc1, fase ≤ 12ms", (bpm) => {
    const { x, times } = metronome(12, bpm);
    const e = run(x).a.tempo!;
    expect(acc1(e.bpm, bpm)).toBe(true);
    for (const t of times.slice(-8))
      expect(gridDistance(e, fluxTime(t), 1)).toBeLessThanOrEqual(0.012);
  });

  it("metrônomo a 200 BPM: Acc2 (metade do tempo é aceita)", () => {
    const { x } = metronome(12, 200);
    expect(acc2(run(x).a.tempo!.bpm, 200)).toBe(true);
  });

  it("ruído branco: confiança abaixo do mínimo (a grade não age)", () => {
    let s = 7;
    const x = new Float32Array(10 * SR).map(() => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return 0.3 * ((s / 2 ** 32) * 2 - 1);
    });
    const e = run(x).a.tempo;
    expect(e === null || e.confidence < CONFIG.TEMPO_MIN_CONFIDENCE).toBe(true);
  });

  it("mudança 100 → 130 BPM: mantém 100 até a troca e trava em 130 em ≤ 6s", () => {
    const x = new Float32Array(22 * SR);
    let t = 0.25;
    for (; t < 10; t += 0.6) clickAt(x, t);
    const change = t;
    for (; t < 21.9; t += 60 / 130) clickAt(x, t);
    const seen: [number, TempoEstimate | null][] = [];
    run(x, { at: (tt, a) => void (tt % 0.5 < BLOCK / SR && seen.push([tt, a.tempo])) });
    const before = seen.filter(([tt]) => tt > 4 && tt < change);
    for (const [, e] of before) expect(acc1(e!.bpm, 100)).toBe(true);
    const locked = seen.find(([tt, e]) => tt > change && e && acc1(e.bpm, 130))!;
    expect(locked).toBeDefined();
    expect(locked[0] - change).toBeLessThanOrEqual(6);
    for (const [, e] of seen.filter(([tt]) => tt > locked[0])) expect(acc1(e!.bpm, 130)).toBe(true);
  });

  it("seek (reset): o tempo volta a ser estimado depois de TEMPO_MIN_S", () => {
    const { x } = metronome(20, 120);
    let at = -1;
    const seen: [number, TempoEstimate | null][] = [];
    run(x, {
      at: (t, a) => {
        if (at < 0 && t >= 10) {
          at = t;
          a.reset(t);
        }
        if (at >= 0) seen.push([t, a.tempo]);
      },
    });
    expect(seen[1]![1]).toBeNull();
    const back = seen.find(([, e]) => e !== null)!;
    expect(back[0] - at).toBeLessThanOrEqual(CONFIG.TEMPO_MIN_S + CONFIG.TEMPO_UPDATE_S + 0.1);
    expect(acc1(back[1]!.bpm, 120)).toBe(true);
  });

  describe("grade: descarta onsets fracos fora do tempo", () => {
    // 120 BPM: forte em cada batida, fraco numa semicolcheia (na grade) e fraco a
    // meia semicolcheia (62,5ms fora da grade).
    const x = new Float32Array(16 * SR);
    const offGrid: number[] = [];
    const onGridWeak: number[] = [];
    const strong: number[] = [];
    for (let t = 0.25; t < 15.9; t += 0.5) {
      clickAt(x, t);
      clickAt(x, t + 0.125, 0.12);
      clickAt(x, t + 0.3125, 0.12);
      strong.push(t);
      onGridWeak.push(t + 0.125);
      offGrid.push(t + 0.3125);
    }
    const withGrid = run(x).notes;
    const noGrid = run(x, { cfg: { ...CONFIG, TEMPO_MIN_CONFIDENCE: Infinity } }).notes;
    const has = (ns: Note[], t: number) => ns.some((n) => Math.abs(n.t - t) < 0.02);
    const lockedAfter = 6; // tempo travado + 8 onsets de histórico de strength

    it("sem a grade, os fracos fora do tempo viram nota", () => {
      expect(offGrid.filter((t) => t > lockedAfter && has(noGrid, t)).length).toBeGreaterThan(15);
    });

    it("com a grade, nenhum fraco fora do tempo depois de travar", () => {
      expect(offGrid.filter((t) => t > lockedAfter && has(withGrid, t))).toEqual([]);
    });

    it("com a grade, fortes e fracos na grade continuam", () => {
      for (const t of [...strong, ...onGridWeak].filter((t) => t > lockedAfter))
        expect(has(withGrid, t), `nota em ${t}`).toBe(has(noGrid, t));
    });
  });
});

describe("GridFilter", () => {
  const est: TempoEstimate = { bpm: 120, period: 0.5, beat: 0, confidence: 0.9 };
  const make = () =>
    new GridFilter({ minConfidence: 0.3, subdivisions: 4, tolS: 0.035, weakRatio: 0.25 });

  it("não age antes de 8 onsets de histórico", () => {
    const g = make();
    for (let i = 0; i < 7; i++) expect(g.reject(est, 0.0625 + i, 0.1)).toBe(false);
  });

  it("forte fora da grade fica; fraco fora sai; fraco na grade fica", () => {
    const g = make();
    for (let i = 0; i < 12; i++) g.reject(est, i * 0.5, 4);
    expect(g.reject(est, 10.0625, 4)).toBe(false);
    expect(g.reject(est, 10.0625, 0.5)).toBe(true);
    expect(g.reject(est, 10.125, 0.5)).toBe(false);
  });

  it("confiança baixa ou sem tempo: nunca descarta", () => {
    const g = make();
    for (let i = 0; i < 12; i++) g.reject(est, i * 0.5, 4);
    expect(g.reject({ ...est, confidence: 0.1 }, 10.0625, 0.5)).toBe(false);
    expect(g.reject(null, 10.0625, 0.5)).toBe(false);
  });
});
