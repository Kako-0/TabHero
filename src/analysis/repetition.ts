// Puro: sem DOM nem APIs de áudio. Roda no worklet e em Node (spec 11).
// Trecho que repete um trecho anterior (1..N compassos antes) recebe as mesmas pistas.
import type { Lane } from "@/shared/types";
import type { TempoEstimate } from "./tempo";

export interface RepeatConfig {
  minConfidence: number;
  maxBars: number;
  beatsPerBar: number;
  /** Contexto comparado antes da nota (batidas). */
  contextBeats: number;
  /** Mínimo de notas no contexto para confiar na repetição. */
  minContext: number;
  /** Fração mínima de notas do contexto casadas com o trecho anterior. */
  minSimilarity: number;
  /** Tolerância de tempo no casamento do contexto (s). */
  tolS: number;
  /** Diferença máxima de altura entre notas tonais "iguais" (semitons). */
  sameSemitones: number;
  /** Diferença máxima de centroide entre notas percussivas "iguais" (razão). */
  sameCentroidRatio: number;
  /** Histórico guardado (s). */
  memoryS: number;
}

export interface NoteRecord {
  t: number;
  lane: Lane;
  tonal: boolean;
  /** MIDI (só tonal). */
  pitch: number;
  /** Hz. */
  centroid: number;
}

export type NoteFeatures = Omit<NoteRecord, "lane">;

export interface RepeatMatch {
  /** Distância até a ocorrência anterior (s). */
  lag: number;
  /** Pista da nota correspondente lá. */
  lane: Lane;
  /** Duração do compasso (s). */
  bar: number;
}

export class RepeatMemory {
  private notes: NoteRecord[] = [];
  private readonly logSameCentroid: number;

  constructor(private readonly cfg: RepeatConfig) {
    this.logSameCentroid = Math.log(cfg.sameCentroidRatio);
  }

  reset(): void {
    this.notes = [];
  }

  noteEmitted(n: NoteRecord): void {
    this.notes.push(n);
    const cut = n.t - this.cfg.memoryS;
    let k = 0;
    while (k < this.notes.length && this.notes[k]!.t < cut) k++;
    if (k > 0) this.notes.splice(0, k);
  }

  /**
   * Ocorrência anterior do trecho que está tocando agora (a mais recente com
   * similaridade ≥ mínimo), ou null.
   */
  find(est: TempoEstimate | null, cur: NoteFeatures): RepeatMatch | null {
    const cfg = this.cfg;
    if (!est || est.confidence < cfg.minConfidence || this.notes.length === 0) return null;
    const bar = cfg.beatsPerBar * est.period;
    // Contexto curto (2 batidas) para engatar logo depois de uma troca de seção;
    // em trechos esparsos, estende até 1 compasso para juntar `minContext` notas.
    let ctxS = cfg.contextBeats * est.period;
    let ctxFrom = this.lowerBound(cur.t - ctxS);
    if (this.notes.length - ctxFrom < cfg.minContext) {
      ctxS = Math.max(ctxS, bar);
      ctxFrom = this.lowerBound(cur.t - ctxS);
    }
    const ctxCount = this.notes.length - ctxFrom;
    if (ctxCount < cfg.minContext) return null;

    for (let k = 1; k <= cfg.maxBars; k++) {
      const lag0 = k * bar;
      if (cur.t - lag0 < this.notes[0]!.t) break;
      // A nota atual define o lag exato (absorve o erro acumulado do período).
      const drift = 0.06 + 0.005 * lag0;
      const m = this.nearest(cur.t - lag0, drift, cur);
      if (!m) continue;
      const lag = cur.t - m.t;

      let matched = 0;
      for (let j = ctxFrom; j < this.notes.length; j++) {
        const n = this.notes[j]!;
        if (this.nearest(n.t - lag, cfg.tolS, n)) matched++;
      }
      const past = this.lowerBound(cur.t - lag) - this.lowerBound(cur.t - lag - ctxS);
      if (matched / Math.max(ctxCount, past) >= cfg.minSimilarity)
        return { lag, lane: m.lane, bar };
    }
    return null;
  }

  /**
   * Alturas (MIDI) das notas tonais em [from, to). É o conteúdo da ocorrência anterior:
   * o mesmo riff dá o mesmo conjunto, qualquer que seja o caminho até ele.
   */
  pitchesIn(from: number, to: number, out: number[]): number[] {
    out.length = 0;
    for (let j = this.lowerBound(from); j < this.notes.length; j++) {
      const n = this.notes[j]!;
      if (n.t >= to) break;
      if (n.tonal) out.push(n.pitch);
    }
    return out;
  }

  /** Nota compatível com `f` mais próxima de `t`, a no máximo `tol`. */
  private nearest(t: number, tol: number, f: NoteFeatures): NoteRecord | null {
    let out: NoteRecord | null = null;
    let bestD = tol;
    for (let j = this.lowerBound(t - tol); j < this.notes.length; j++) {
      const n = this.notes[j]!;
      if (n.t > t + tol) break;
      const d = Math.abs(n.t - t);
      if (d <= bestD && this.compatible(n, f)) {
        bestD = d;
        out = n;
      }
    }
    return out;
  }

  private compatible(a: NoteFeatures, b: NoteFeatures): boolean {
    if (a.tonal !== b.tonal) return false;
    if (a.tonal) return Math.abs(a.pitch - b.pitch) < this.cfg.sameSemitones;
    return (
      Math.abs(Math.log(Math.max(a.centroid, 1) / Math.max(b.centroid, 1))) < this.logSameCentroid
    );
  }

  /** Primeiro índice com t ≥ `t`. */
  private lowerBound(t: number): number {
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid]!.t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
