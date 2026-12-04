import { describe, expect, it } from "vitest";
import { ContourLanes, PitchSalience } from "@/analysis/melody";
import { RepeatMemory, type NoteRecord } from "@/analysis/repetition";
import { Stft } from "@/analysis/stft";
import { createStreamAnalyzer, type AnalyzerConfig } from "@/analysis/streamAnalyzer";
import type { TempoEstimate } from "@/analysis/tempo";
import { CONFIG } from "@/shared/config";
import type { AnalyzerMsg, Lane } from "@/shared/types";

type Note = Extract<AnalyzerMsg, { type: "note" }>;
const hzOf = (m: number) => 440 * 2 ** ((m - 69) / 12);
const midiOf = (f: number) => 69 + 12 * Math.log2(f / 440);

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 2 ** 32) * 2 - 1;
  };
}

describe("PitchSalience (quadros sintéticos, 22.050 Hz)", () => {
  const SR = CONFIG.ANALYSIS_SR;
  const N = CONFIG.FFT_SIZE;
  const sal = new PitchSalience(SR, N);
  const stft = new Stft(N);
  const mag = new Float64Array(N / 2 + 1);
  const r = rng(5);
  const harm =
    (f: number, amp = 0.3) =>
    (i: number) => {
      let s = 0;
      for (let h = 1; h <= 8 && h * f < SR / 2; h++)
        s += Math.sin((2 * Math.PI * h * f * i) / SR) / h;
      return amp * s;
    };
  const sine = (f: number) => (i: number) => 0.3 * Math.sin((2 * Math.PI * f * i) / SR);
  const kick = (i: number) =>
    0.8 * Math.sin((2 * Math.PI * (50 + 70 * Math.exp(-i / 800)) * i) / SR) * Math.exp(-i / 3000);
  const noise = () => 0.3 * r();
  let prev = 0;
  const hat = (i: number) => {
    const n = r();
    const y = 0.5 * (n - prev);
    prev = n;
    return y * Math.exp(-i / 800);
  };
  const click = (i: number) => (i < 48 ? (i % 2 ? -1 : 1) * 0.8 * Math.exp(-i / 12) : 0);
  const mix =
    (...fs: ((i: number) => number)[]) =>
    (i: number) =>
      fs.reduce((s, f) => s + f(i), 0);
  const detect = (f: (i: number) => number) => {
    const frame = new Float32Array(N);
    for (let i = 0; i < N; i++) frame[i] = f(i);
    stft.magnitude(frame, mag);
    return sal.detect(mag);
  };

  it.each([110, 220, 440, 880, 1760])("tom harmônico de %d Hz: altura ± ½ semitom, tonal", (f) => {
    const s = detect(harm(f));
    expect(Math.abs(s.pitch - midiOf(f))).toBeLessThan(0.5);
    expect(s.tonality).toBeGreaterThanOrEqual(CONFIG.MELODY_TONALITY_MIN);
  });

  // 1 bin = 10,8 Hz ≈ 1 semitom em 180 Hz: sem harmônicos para refinar, a tolerância é 1 semitom.
  it.each([
    [180, 1],
    [3200, 0.5],
    [4500, 0.5],
  ])(
    "senoide de %d Hz: altura ± %d semitom, sem sub-harmônico; não tonal (1 harmônico)",
    (f, tol) => {
      const s = detect(sine(f));
      expect(Math.abs(s.pitch - midiOf(f))).toBeLessThan(tol);
      expect(s.tonality).toBe(0);
    },
  );

  it.each([
    ["bumbo", kick],
    ["chimbal", hat],
    ["click", click],
    ["ruído", noise],
  ] as const)("%s: não tonal", (_, f) => {
    expect(detect(f).tonality).toBeLessThan(CONFIG.MELODY_TONALITY_MIN);
  });

  it.each([
    ["bumbo", kick],
    ["chimbal", hat],
    ["baixo em 110 Hz", harm(110, 0.2)],
  ] as const)("melodia em 440 Hz + %s: a melodia predomina", (_, f) => {
    const s = detect(mix(harm(440), f));
    expect(Math.abs(s.pitch - 69)).toBeLessThan(0.5);
    expect(s.tonality).toBeGreaterThanOrEqual(CONFIG.MELODY_TONALITY_MIN);
  });
});

describe("ContourLanes", () => {
  const make = () =>
    new ContourLanes({
      windowS: CONFIG.MELODY_WINDOW_S,
      maxGapS: CONFIG.MELODY_MAX_GAP_S,
      sameSemitones: CONFIG.MELODY_SAME_SEMITONES,
    });
  /** Toca a sequência (uma nota a cada 0,25s) e devolve as pistas. */
  const play = (c: ContourLanes, pitches: number[], t0 = 0) =>
    pitches.map((p, k) => {
      const t = t0 + k * 0.25;
      const { lane } = c.assign(t, p);
      c.noteEmitted(t, p, lane);
      return lane;
    });

  it("subiu → à direita, desceu → à esquerda, mesma nota → mesma pista (ou saturou)", () => {
    const pitches = [60, 62, 64, 67, 64, 62, 60, 55, 60, 60, 72, 71, 69, 67, 65, 64, 62, 60];
    const lanes = play(make(), pitches);
    for (let k = 1; k < pitches.length; k++) {
      const d = pitches[k]! - pitches[k - 1]!;
      const [a, b] = [lanes[k - 1]!, lanes[k]!];
      if (d === 0) expect(b).toBe(a);
      else if (d > 0) expect(b > a || (a === 3 && b === 3)).toBe(true);
      else expect(b < a || (a === 0 && b === 0)).toBe(true);
    }
  });

  it("grau conjunto (≤ 1 tom) anda no máximo 1 pista", () => {
    const c = make();
    play(c, [48, 50, 52, 53, 55, 57, 59, 60, 72, 74, 76, 77]); // histórico largo
    const lanes = play(c, [60, 61, 63, 65, 64, 62, 61, 63], 3);
    for (let k = 1; k < lanes.length; k++)
      expect(Math.abs(lanes[k]! - lanes[k - 1]!)).toBeLessThanOrEqual(1);
  });

  it("depois de uma pausa > MELODY_MAX_GAP_S, o contorno não se aplica (só os quartis)", () => {
    const c = make();
    play(c, [60, 62, 64, 65, 67, 69, 71, 72]);
    const { lane } = c.assign(10, 50);
    expect(lane).toBe(0);
  });
});

describe("RepeatMemory", () => {
  const est: TempoEstimate = { bpm: 120, period: 0.5, beat: 0, confidence: 0.9 };
  const make = () =>
    new RepeatMemory({
      minConfidence: CONFIG.TEMPO_MIN_CONFIDENCE,
      maxBars: CONFIG.REPEAT_MAX_BARS,
      beatsPerBar: CONFIG.REPEAT_BEATS_PER_BAR,
      contextBeats: CONFIG.REPEAT_CONTEXT_BEATS,
      minContext: CONFIG.REPEAT_MIN_CONTEXT,
      minSimilarity: CONFIG.REPEAT_MIN_SIMILARITY,
      tolS: CONFIG.REPEAT_TOL_S,
      sameSemitones: CONFIG.MELODY_SAME_SEMITONES,
      sameCentroidRatio: CONFIG.REPEAT_SAME_CENTROID_RATIO,
      memoryS: CONFIG.REPEAT_MEMORY_S,
    });
  const riff = [60, 64, 67, 72, 67, 64, 62, 59];
  const rec = (t: number, pitch: number, lane: Lane): NoteRecord => ({
    t,
    lane,
    tonal: true,
    pitch,
    centroid: 1000,
  });

  /** Compasso 0 com pistas `lanes`; compasso 1 até a nota `upTo` (exclusive) com pistas 0. */
  function setup(lanes: Lane[], upTo: number) {
    const m = make();
    riff.forEach((p, k) => m.noteEmitted(rec(k * 0.25, p, lanes[k]!)));
    for (let k = 0; k < upTo; k++) m.noteEmitted(rec(2 + k * 0.25, riff[k]!, 0));
    return m;
  }

  it("trecho repetido: acha a ocorrência anterior (lag de 1 compasso) e a nota correspondente", () => {
    const m = setup([0, 1, 2, 3, 2, 1, 0, 0], 5);
    const cur = { t: 2 + 5 * 0.25, tonal: true, pitch: riff[5]!, centroid: 1000 };
    const r = m.find(est, cur)!;
    expect(r.lag).toBeCloseTo(2, 6);
    expect(r.lane).toBe(1);
    expect(r.bar).toBeCloseTo(2, 6);
  });

  it("pitchesIn: alturas de 1 compasso a partir da nota correspondente = um ciclo do riff", () => {
    const m = setup([0, 1, 2, 3, 2, 1, 0, 0], 5);
    const pool = m.pitchesIn(1.25, 3.25, []);
    expect([...pool].sort((a, b) => a - b)).toEqual([...riff].sort((a, b) => a - b));
  });

  it("altura diferente na nota atual: não copia", () => {
    const m = setup([0, 1, 2, 3, 2, 1, 0, 0], 5);
    expect(m.find(est, { t: 3.25, tonal: true, pitch: 70, centroid: 1000 })).toBeNull();
  });

  it("contexto curto demais, ou tempo sem confiança: não copia", () => {
    const m = setup([0, 1, 2, 3, 2, 1, 0, 0], 2);
    expect(m.find(est, { t: 2.5, tonal: true, pitch: riff[2]!, centroid: 1000 })).toBeNull();
    const m2 = setup([0, 1, 2, 3, 2, 1, 0, 0], 5);
    const cur = { t: 3.25, tonal: true, pitch: riff[5]!, centroid: 1000 };
    expect(m2.find({ ...est, confidence: 0.1 }, cur)).toBeNull();
    expect(m2.find(null, cur)).toBeNull();
  });
});

describe("pistas musicais no streamAnalyzer (spec 11)", () => {
  const SR = 48000;
  const BAR = 2; // 120 BPM, 4/4
  const T0 = 0.5;
  const A = [60, 62, 64, 67, 64, 62, 60, 55];
  const B = [69, 67, 65, 64, 65, 67, 69, 72];

  /** Melodia em colcheias (tom com 6 harmônicos), bumbo nos tempos 1 e 3, chimbal no contratempo. */
  function song(form: string, withMelody = true) {
    const r = rng(9);
    const x = new Float32Array(Math.round((T0 + form.length * BAR + 1) * SR));
    const melody: { t: number; m: number; bar: number }[] = [];
    const drums: { t: number; kind: "kick" | "hat"; bar: number }[] = [];
    [...form].forEach((sec, b) => {
      const riff = sec === "A" ? A : B;
      if (withMelody)
        riff.forEach((m, k) => {
          const t = T0 + b * BAR + k * 0.25;
          const f = hzOf(m);
          const i0 = Math.round(t * SR);
          const n = Math.round(0.22 * SR);
          for (let j = 0; j < n; j++) {
            const tt = j / SR;
            const env =
              Math.min(1, tt / 0.003) *
              Math.min(1, (n - j) / (0.02 * SR)) *
              (0.6 + 0.4 * Math.exp(-tt / 0.05));
            let s = 0;
            for (let h = 1; h <= 6; h++) s += Math.sin(2 * Math.PI * h * f * tt) / h;
            x[i0 + j]! += 0.25 * env * s;
          }
          melody.push({ t, m, bar: b });
        });
      for (let q = 0; q < 4; q++) {
        const tk = T0 + b * BAR + q * 0.5;
        if (q % 2 === 0) {
          let ph = 0;
          const i0 = Math.round(tk * SR);
          for (let j = 0; j < 0.15 * SR; j++) {
            ph += (2 * Math.PI * (50 + 90 * Math.exp(-j / 1500))) / SR;
            x[i0 + j]! += 0.7 * Math.sin(ph) * Math.exp(-j / 4000);
          }
          if (!withMelody) drums.push({ t: tk, kind: "kick", bar: b });
        }
        const th = tk + 0.125;
        const i0 = Math.round(th * SR);
        let p = 0;
        for (let j = 0; j < 0.05 * SR; j++) {
          const v = r();
          x[i0 + j]! += 0.25 * (v - p) * Math.exp(-j / 600);
          p = v;
        }
        drums.push({ t: th, kind: "hat", bar: b });
      }
    });
    return { x, melody, drums };
  }

  function run(x: Float32Array, cfg: AnalyzerConfig = CONFIG): Note[] {
    const a = createStreamAnalyzer(SR, cfg);
    const out: Note[] = [];
    for (let s = 0; s + 128 <= x.length; s += 128)
      for (const m of a.push(x.subarray(s, s + 128), s / SR)) if (m.type === "note") out.push(m);
    return out;
  }

  const at = (ns: Note[], t: number) => ns.find((n) => Math.abs(n.t - t) < 0.03);
  const barLanes = (ns: Note[], mel: { t: number; bar: number }[], bar: number) =>
    mel.filter((m) => m.bar === bar).map((m) => at(ns, m.t)?.lane ?? null);

  const { x, melody } = song("AAAABBAA");
  const notes = run(x);
  const noRepeat = run(x, { ...CONFIG, REPEAT_MIN_SIMILARITY: Infinity });

  it("toda nota da melodia sai, depois do blank", () => {
    for (const m of melody.filter((m) => m.t >= CONFIG.BLANK_AFTER_RESET_S))
      expect(at(notes, m.t), `nota em ${m.t}`).toBeDefined();
  });

  it("contorno: a direção da pista segue a da altura em 100% dos pares (saturação nas bordas aceita)", () => {
    const mel = melody.filter((m) => m.t >= CONFIG.BLANK_AFTER_RESET_S);
    let pairs = 0;
    for (let k = 1; k < mel.length; k++) {
      const a = at(notes, mel[k - 1]!.t)!.lane;
      const b = at(notes, mel[k]!.t)!.lane;
      const d = mel[k]!.m - mel[k - 1]!.m;
      pairs++;
      if (d === 0) expect(b).toBe(a);
      else if (d > 0) expect(b > a || (a === 3 && b === 3), `${mel[k]!.t}`).toBe(true);
      else expect(b < a || (a === 0 && b === 0), `${mel[k]!.t}`).toBe(true);
      if (Math.abs(d) <= 2) expect(Math.abs(b - a)).toBeLessThanOrEqual(1);
    }
    expect(pairs).toBeGreaterThan(40);
  });

  it("repetição: os compassos A depois do aquecimento saem idênticos (inclusive depois do B)", () => {
    const ref = barLanes(notes, melody, 2);
    expect(barLanes(notes, melody, 3)).toEqual(ref);
    expect(barLanes(notes, melody, 7)).toEqual(ref);
  });

  it("sem a memória de repetição, o A depois do B sai diferente (o histórico de alturas mudou)", () => {
    expect(barLanes(noRepeat, melody, 7)).not.toEqual(barLanes(noRepeat, melody, 2));
  });

  it("só bateria: bumbo à esquerda do chimbal, e o padrão se repete a cada compasso", () => {
    const d = song("AAAAAA", false);
    const ns = run(d.x);
    const late = d.drums.filter((x) => x.bar >= 3);
    // Parte dos chimbais logo após o bumbo não vira onset (gate de energia da spec 04).
    const lanesOf = (kind: string) =>
      late.filter((x) => x.kind === kind).flatMap((x) => at(ns, x.t)?.lane ?? []);
    const kicks = lanesOf("kick");
    const hats = lanesOf("hat");
    expect(kicks.length).toBeGreaterThan(4);
    expect(hats.length).toBeGreaterThan(4);
    expect(Math.max(...kicks)).toBeLessThan(Math.min(...hats));
    const byBar = (b: number) => d.drums.filter((x) => x.bar === b).map((x) => at(ns, x.t)?.lane);
    expect(byBar(4)).toEqual(byBar(3));
    expect(byBar(5)).toEqual(byBar(3));
  });
});
