// Puro: sem DOM nem APIs de áudio. Roda no worklet e em Node (spec 04).
import { CONFIG } from "@/shared/config";
import type { AnalyzerMsg, Lane } from "@/shared/types";
import { AutoGain } from "./autoGain";
import { PitchTracker, rms, SpectralFeatures } from "./features";
import { LaneAssigner } from "./lanes";
import { LoudnessGate } from "./loudnessGate";
import { ContourLanes, PitchSalience } from "./melody";
import { OnsetDetector } from "./onset";
import { NoteFilter } from "./postprocess";
import { LinearResampler } from "./resampler";
import { RepeatMemory } from "./repetition";
import { SampleRing, Stft } from "./stft";
import { SustainTracker } from "./sustain";
import { GridFilter, TempoTracker, type TempoEstimate } from "./tempo";

type Widen<T> = T extends number ? number : T;
/** Parâmetros do analisador (subconjunto do CONFIG, ajustável pela suíte 08). */
export type AnalyzerConfig = { -readonly [K in keyof typeof CONFIG]: Widen<(typeof CONFIG)[K]> };

export interface StreamAnalyzer {
  /** Bloco mono no SR de entrada; t0 = procTime da primeira amostra. */
  push(block: Float32Array, t0: number): AnalyzerMsg[];
  /** Descarta o estado e ignora amostras com procTime < `at`. Devolve `sustain-end` (se havia) e `reset-ack`. */
  reset(at: number): AnalyzerMsg[];
  /** Tempo estimado (spec 10), ou null enquanto não há material suficiente. */
  readonly tempo: TempoEstimate | null;
}

export function createStreamAnalyzer(
  inputSampleRate: number,
  cfg: AnalyzerConfig = CONFIG,
): StreamAnalyzer {
  return new Analyzer(inputSampleRate, cfg);
}

/** Centroide = mediana dos 5 quadros (~50ms) a partir do onset; pico de rms idem. */
const POST_ONSET_FRAMES = 5;
/** Altura/tonalidade = mediana de 4 quadros a partir de meia janela após o onset (janela toda depois do ataque). */
const MELODY_FRAMES = 4;
const FEATURE_RING = 64;
const FEATURE_MASK = FEATURE_RING - 1;

class Analyzer implements StreamAnalyzer {
  private readonly sr: number;
  private readonly n: number;
  private readonly hop: number;
  private readonly hopS: number;
  /** Atraso entre a amostra central de um quadro e o fim dele (s). */
  private readonly halfFrameS: number;
  private readonly lookahead: number;

  /** Normaliza o volume antes de tudo (etapa 0). Não é zerado no `reset`. */
  private readonly agc: AutoGain;
  private readonly stft: Stft;
  private readonly spectral: SpectralFeatures;
  private readonly pitch: PitchTracker;
  private readonly onsets: OnsetDetector;
  private readonly lanes: LaneAssigner;
  /** Não é zerado no `reset` (como o AGC: o volume não muda com o seek). */
  private readonly loudness: LoudnessGate;
  private readonly filter: NoteFilter;
  private readonly sustain: SustainTracker;
  /** Zerado no início de cada fluxo, mas guarda o último BPM como prior. */
  private readonly tempoTracker: TempoTracker;
  private readonly grid: GridFilter;
  private readonly salience: PitchSalience;
  /** Pista das notas tonais (spec 11). As percussivas usam `lanes` (centroide). */
  private readonly contour: ContourLanes;
  private readonly repeats: RepeatMemory;

  private readonly ringSize: number;
  private resampler!: LinearResampler;
  private ring!: SampleRing;
  private readonly frame: Float32Array;
  private readonly pitchFrame: Float32Array;
  private readonly mag: Float64Array;
  private readonly centroids = new Float64Array(FEATURE_RING);
  private readonly rmsByFrame = new Float64Array(FEATURE_RING);
  /** rms do quadro antes do AGC (o nível real da música). */
  private readonly levelByFrame = new Float64Array(FEATURE_RING);
  private readonly cScratch = new Float64Array(POST_ONSET_FRAMES);
  private readonly pitchByFrame = new Float64Array(FEATURE_RING);
  private readonly tonalityByFrame = new Float64Array(FEATURE_RING);
  private readonly mScratch = new Float64Array(MELODY_FRAMES);
  private readonly pool: number[] = [];

  /** procTime da amostra 0 do fluxo atual; null = fluxo ainda não começou. */
  private base: number | null = null;
  /** Amostras de entrada recebidas no fluxo atual (para detectar buracos). */
  private inputCount = 0;
  /** Quadros já calculados no fluxo atual. */
  private frames = 0;
  private ignoreBefore = -Infinity;
  private nextId = 1;

  constructor(
    private readonly inputRate: number,
    private readonly cfg: AnalyzerConfig,
  ) {
    this.sr = cfg.ANALYSIS_SR;
    this.n = cfg.FFT_SIZE;
    this.hop = cfg.HOP;
    this.hopS = this.hop / this.sr;
    this.halfFrameS = this.n / 2 / this.sr;
    // O quadro i só fica completo meia janela depois do seu centro; o lookahead
    // em quadros é o que sobra do orçamento ANALYSIS_LOOKAHEAD_S.
    this.lookahead = Math.max(
      POST_ONSET_FRAMES + 1,
      Math.ceil(this.n / 2 / this.hop) + MELODY_FRAMES,
      Math.floor((cfg.ANALYSIS_LOOKAHEAD_S - this.halfFrameS) / this.hopS),
    );

    this.agc = new AutoGain(inputRate, {
      targetRms: cfg.AGC_TARGET_RMS,
      tauS: cfg.AGC_TAU_S,
      maxGain: cfg.AGC_MAX_GAIN,
      silenceRms: cfg.AGC_SILENCE_RMS,
    });
    this.stft = new Stft(this.n);
    this.spectral = new SpectralFeatures(this.sr, this.n);
    this.pitch = new PitchTracker(this.sr, this.n);
    this.onsets = new OnsetDetector({
      pastFrames: Math.round(1 / this.hopS),
      lookahead: this.lookahead,
      peakRadius: 3,
      k: cfg.ONSET_K,
      deltaRatio: cfg.ONSET_DELTA_RATIO,
      minGapFrames: Math.round(cfg.ONSET_MIN_GAP_S / this.hopS),
    });
    this.lanes = new LaneAssigner(cfg.LANE_WINDOW_S);
    this.loudness = new LoudnessGate({
      gateDb: cfg.LOUDNESS_GATE_DB,
      releaseDbPerS: cfg.LOUDNESS_RELEASE_DB_S,
      silentReleaseDbPerS: cfg.LOUDNESS_SILENT_RELEASE_DB_S,
      frameS: this.hopS,
    });
    this.filter = new NoteFilter({
      blankAfterResetS: cfg.BLANK_AFTER_RESET_S,
      laneMinGapS: cfg.LANE_MIN_GAP_S,
      maxNotesPerS: cfg.MAX_NOTES_PER_S,
    });
    this.sustain = new SustainTracker({
      minS: cfg.SUSTAIN_MIN_S,
      energyRatio: cfg.SUSTAIN_ENERGY_RATIO,
      pitchToleranceSemitones: cfg.SUSTAIN_PITCH_TOLERANCE_SEMITONES,
      minClarity: cfg.SUSTAIN_MIN_CLARITY,
      extendIntervalS: cfg.SUSTAIN_EXTEND_INTERVAL_S,
      settleFrames: Math.ceil(this.n / 2 / this.hop),
    });
    this.tempoTracker = new TempoTracker({
      frameS: this.hopS,
      windowS: cfg.TEMPO_WINDOW_S,
      minS: cfg.TEMPO_MIN_S,
      updateS: cfg.TEMPO_UPDATE_S,
      minBpm: cfg.TEMPO_MIN_BPM,
      maxBpm: cfg.TEMPO_MAX_BPM,
      priorBpm: cfg.TEMPO_PRIOR_BPM,
      priorOctaves: cfg.TEMPO_PRIOR_OCTAVES,
      switchUpdates: cfg.TEMPO_SWITCH_UPDATES,
    });
    this.grid = new GridFilter({
      minConfidence: cfg.TEMPO_MIN_CONFIDENCE,
      subdivisions: cfg.TEMPO_SUBDIVISIONS,
      tolS: cfg.TEMPO_GRID_TOL_S,
      weakRatio: cfg.TEMPO_WEAK_RATIO,
    });
    this.salience = new PitchSalience(this.sr, this.n);
    this.contour = new ContourLanes({
      windowS: cfg.MELODY_WINDOW_S,
      maxGapS: cfg.MELODY_MAX_GAP_S,
      sameSemitones: cfg.MELODY_SAME_SEMITONES,
    });
    this.repeats = new RepeatMemory({
      minConfidence: cfg.TEMPO_MIN_CONFIDENCE,
      maxBars: cfg.REPEAT_MAX_BARS,
      beatsPerBar: cfg.REPEAT_BEATS_PER_BAR,
      contextBeats: cfg.REPEAT_CONTEXT_BEATS,
      minContext: cfg.REPEAT_MIN_CONTEXT,
      minSimilarity: cfg.REPEAT_MIN_SIMILARITY,
      tolS: cfg.REPEAT_TOL_S,
      sameSemitones: cfg.MELODY_SAME_SEMITONES,
      sameCentroidRatio: cfg.REPEAT_SAME_CENTROID_RATIO,
      memoryS: cfg.REPEAT_MEMORY_S,
    });
    this.frame = new Float32Array(this.n);
    this.pitchFrame = new Float32Array(this.n);
    this.mag = new Float64Array(this.stft.bins);

    // O ring guarda o quadro mais antigo ainda não decidido (pitch do sustain).
    let size = 1;
    while (size < this.n + (this.lookahead + 2) * this.hop) size *= 2;
    this.ringSize = size;
  }

  get tempo(): TempoEstimate | null {
    return this.tempoTracker.estimate;
  }

  push(block: Float32Array, t0: number): AnalyzerMsg[] {
    const out: AnalyzerMsg[] = [];
    let input = block;
    let start = t0;
    if (t0 < this.ignoreBefore) {
      const skip = Math.ceil((this.ignoreBefore - t0) * this.inputRate - 1e-6);
      if (skip >= block.length) return out;
      input = block.subarray(skip);
      start = t0 + skip / this.inputRate;
    }

    // Buraco no fluxo (ex.: set-active false → true): recomeça como um início novo.
    if (this.base !== null) {
      const expected = this.base + this.inputCount / this.inputRate;
      if (Math.abs(start - expected) > 1.5 / this.inputRate) this.stop(out);
    }
    if (this.base === null) this.begin(start);

    const x = this.agc.process(input);
    this.inputCount += input.length;
    const y = this.resampler.process(x);
    this.ring.push(y);
    while (this.ring.count >= this.frames * this.hop + this.n) this.analyzeFrame(out);
    return out;
  }

  reset(at: number): AnalyzerMsg[] {
    const out: AnalyzerMsg[] = [];
    this.stop(out);
    this.ignoreBefore = at;
    out.push({ type: "reset-ack", at });
    return out;
  }

  private begin(start: number): void {
    this.base = start;
    this.inputCount = 0;
    this.frames = 0;
    this.resampler = new LinearResampler(this.inputRate, this.sr);
    this.ring = new SampleRing(this.ringSize);
    this.spectral.reset();
    this.onsets.reset();
    this.lanes.reset();
    this.tempoTracker.reset();
    this.grid.reset();
    this.contour.reset();
    this.repeats.reset();
    this.filter.restart(start);
  }

  /** Encerra o fluxo atual (sustain ativo termina); o próximo push recomeça. */
  private stop(out: AnalyzerMsg[]): void {
    this.sustain.reset(out);
    this.base = null;
  }

  private frameTime(i: number): number {
    return this.base! + (i * this.hop + this.n / 2) / this.sr;
  }

  private analyzeFrame(out: AnalyzerMsg[]): void {
    const k = this.frames++;
    this.ring.read(k * this.hop, this.frame);
    this.stft.magnitude(this.frame, this.mag);
    this.centroids[k & FEATURE_MASK] = this.spectral.centroid(this.mag);
    const sal = this.salience.detect(this.mag);
    this.pitchByFrame[k & FEATURE_MASK] = sal.pitch;
    this.tonalityByFrame[k & FEATURE_MASK] = sal.tonality;
    const r = rms(this.frame);
    this.rmsByFrame[k & FEATURE_MASK] = r;
    // O ganho muda devagar (τ de segundos): o do último bloco vale para o quadro inteiro.
    const level = r / this.agc.gain;
    this.levelByFrame[k & FEATURE_MASK] = level;
    this.loudness.push(level);
    const flux = this.spectral.flux(this.mag);
    this.tempoTracker.push(flux, this.frameTime(k));

    const d = this.onsets.push(flux);
    if (!d) return;
    const i = d.frame;
    const ti = this.frameTime(i);
    if (d.onset) this.onOnset(i, ti + d.offset * this.hopS, d.strength, out);
    this.sustain.onFrame(
      {
        index: i,
        time: ti,
        rms: this.rmsByFrame[i & FEATURE_MASK]!,
        pitch: () => {
          this.ring.read(i * this.hop, this.pitchFrame);
          return this.pitch.detect(this.pitchFrame);
        },
      },
      out,
    );
  }

  private onOnset(i: number, tPeak: number, strength: number, out: AnalyzerMsg[]): void {
    // Gate de energia: o fim de uma nota também gera flux positivo (vazamento espectral
    // da janela), mas derruba o rms. Compara as janelas inteiras antes e depois do pico.
    const half = Math.ceil(this.n / 2 / this.hop);
    if (i >= half) {
      const before = this.rmsByFrame[(i - half) & FEATURE_MASK]!;
      const after = this.rmsByFrame[(i + half) & FEATURE_MASK]!;
      if (after < this.cfg.ONSET_ENERGY_GATE * before) return;
    }

    const c = this.cScratch;
    let peak = 0;
    let level = 0;
    for (let j = 0; j < POST_ONSET_FRAMES; j++) {
      c[j] = this.centroids[(i + j) & FEATURE_MASK]!;
      peak = Math.max(peak, this.rmsByFrame[(i + j) & FEATURE_MASK]!);
      level = Math.max(level, this.levelByFrame[(i + j) & FEATURE_MASK]!);
    }
    // Gate de nível: muito abaixo da música (fim do vídeo, ruído de fundo) não é nota.
    if (!this.loudness.passes(level)) return;
    c.sort();
    const centroid = c[POST_ONSET_FRAMES >> 1]!;

    const t = tPeak - this.cfg.ANALYZER_OFFSET_S;

    // Pista (spec 11): tonal → contorno melódico; percussiva → timbre (centroide).
    // Um trecho que repete um anterior copia as pistas de lá.
    const m = this.mScratch;
    for (let j = 0; j < MELODY_FRAMES; j++)
      m[j] = this.tonalityByFrame[(i + half + j) & FEATURE_MASK]!;
    m.sort();
    const tonal = median(m) >= this.cfg.MELODY_TONALITY_MIN;
    for (let j = 0; j < MELODY_FRAMES; j++)
      m[j] = this.pitchByFrame[(i + half + j) & FEATURE_MASK]!;
    m.sort();
    const pitch = tonal ? median(m) : 0;
    const features = { t, tonal, pitch, centroid };
    const rep = this.repeats.find(this.tempoTracker.estimate, features);
    let choice: { lane: Lane; alt: Lane };
    if (tonal) {
      // Trecho repetido: os quartis vêm das alturas de 1 compasso da ocorrência anterior,
      // a partir da nota correspondente (num riff que repete, um ciclo inteiro dele), e
      // não do histórico recente, que depende de onde a partida começou.
      const pool = rep
        ? this.repeats.pitchesIn(t - rep.lag, t - rep.lag + rep.bar, this.pool)
        : undefined;
      choice = this.contour.assign(t, pitch, pool);
    } else {
      choice = this.lanes.assign(t, centroid);
      // Percussiva repetida: copia a pista da nota correspondente.
      if (rep && rep.lane !== choice.lane) choice = { lane: rep.lane, alt: choice.lane };
    }

    // Grade (spec 10): nota fraca fora das subdivisões da batida é ruído. A fase vem
    // dos picos do flux, então compara com tPeak (sem o ANALYZER_OFFSET_S).
    if (this.grid.reject(this.tempoTracker.estimate, tPeak, strength)) return;
    const lane: Lane | null = this.filter.accept(t, choice.lane, choice.alt, strength);
    if (lane === null) return;
    this.lanes.noteEmitted(lane, centroid);
    if (tonal) this.contour.noteEmitted(t, pitch, lane);
    this.repeats.noteEmitted({ ...features, lane });
    const id = this.nextId++;
    out.push({ type: "note", id, t, lane, strength });
    this.sustain.onNote(id, lane, t, i, peak, out);
  }
}

/** Mediana de um array já ordenado. */
function median(sorted: Float64Array): number {
  const n = sorted.length;
  const h = n >> 1;
  return n % 2 ? sorted[h]! : (sorted[h - 1]! + sorted[h]!) / 2;
}
