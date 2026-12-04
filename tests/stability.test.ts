import { describe, expect, it } from "vitest";
import { compareRuns, evaluateRepetition, matchByTime, play, rates } from "../quality/stability";

const SR = 48000;

/** Distância (s) ao click mais próximo da grade 0,25 + k·0,5. */
const gridErr = (t: number) => Math.abs(t - 0.25 - Math.round((t - 0.25) / 0.5) * 0.5);

/** Clicks a `perSecond` por `seconds` segundos, a partir de 0,25s. */
function clicks(seconds: number, perSecond: number): Float32Array {
  const x = new Float32Array(Math.round(seconds * SR));
  for (let t = 0.25; t < seconds - 0.01; t += 1 / perSecond) {
    const i = Math.round(t * SR);
    for (let j = 0; j < 48; j++) x[i + j] = (j % 2 ? -1 : 1) * 0.8 * Math.exp(-j / 12);
  }
  return x;
}

describe("matchByTime", () => {
  it("casa 1-para-1, os pares mais próximos primeiro", () => {
    const a = [{ t: 1 }, { t: 1.02 }];
    const b = [{ t: 1.015 }];
    expect(matchByTime(a, b, 0.03)).toEqual([{ a: 1, b: 0 }]);
  });

  it("não casa fora da tolerância", () => {
    expect(matchByTime([{ t: 1 }], [{ t: 1.05 }], 0.03)).toEqual([]);
  });
});

describe("compareRuns", () => {
  it("conta pistas iguais e só compara dentro da janela", () => {
    const ref = [
      { t: 1, lane: 0 as const, seg: 0 },
      { t: 3, lane: 1 as const, seg: 0 },
      { t: 12, lane: 2 as const, seg: 0 },
    ];
    const test = [
      { t: 3.01, lane: 1 as const, seg: 0 },
      { t: 12, lane: 3 as const, seg: 0 },
    ];
    const c = compareRuns(ref, test, { from: 2, to: 20, lateFrom: 10 });
    expect(c).toMatchObject({
      ref: 2,
      test: 2,
      matched: 2,
      sameLane: 1,
      matchedLate: 1,
      sameLaneLate: 0,
    });
    expect(rates(c).f1).toBe(1);
    expect(rates(c).lane).toBe(0.5);
  });
});

describe("play", () => {
  const x = clicks(6, 2);

  it("é reprodutível e devolve tempos da música", () => {
    const a = play(x, SR, { segments: [{ from: 0, to: 6 }] });
    const b = play(x, SR, { segments: [{ from: 0, to: 6 }] });
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(0);
    // Clicks em 0,25 + k·0,5: os tempos voltam no eixo da música (não no procTime).
    for (const n of a) expect(gridErr(n.t)).toBeLessThan(0.02);
  });

  it("mapeia o tempo depois de um seek", () => {
    const notes = play(x, SR, {
      segments: [
        { from: 0, to: 3 },
        { from: 0.5, to: 6 },
      ],
    });
    // Depois do seek para 0,5 só há notas após o blank (2s): t ≥ 2,5 no tempo da música.
    const after = notes.filter((n) => n.seg === 1);
    expect(after.every((n) => n.t >= 2.5)).toBe(true);
    expect(after.length).toBeGreaterThan(0);
    for (const n of after) expect(gridErr(n.t)).toBeLessThan(0.02);
  });
});

describe("evaluateRepetition (spec 11)", () => {
  it("riff tonal repetido: a 2ª passada sai nas mesmas pistas", () => {
    const riff = [60, 62, 64, 67, 64, 62, 60, 55];
    const x = new Float32Array(Math.round(32 * SR));
    for (let k = 0; 0.5 + k * 0.25 < 31.5; k++) {
      const f = 440 * 2 ** ((riff[k % 8]! - 69) / 12);
      const i0 = Math.round((0.5 + k * 0.25) * SR);
      const n = Math.round(0.22 * SR);
      for (let j = 0; j < n; j++) {
        const t = j / SR;
        const env = Math.min(1, t / 0.003) * Math.min(1, (n - j) / (0.02 * SR));
        let s = 0;
        for (let h = 1; h <= 6; h++) s += Math.sin(2 * Math.PI * h * f * t) / h;
        x[i0 + j]! += 0.25 * env * s;
      }
    }
    const r = evaluateRepetition(x, SR)!;
    expect(r.withMemory.ref).toBeGreaterThan(40);
    expect(rates(r.withMemory).f1).toBeGreaterThan(0.95);
    expect(rates(r.withMemory).lane).toBeGreaterThanOrEqual(0.9);
  });

  it("faixa curta demais: null", () => {
    expect(evaluateRepetition(new Float32Array(10 * SR), SR)).toBeNull();
  });
});
