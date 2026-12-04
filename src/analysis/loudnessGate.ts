// Puro: sem DOM nem APIs de áudio. Roda no worklet e em Node (spec 04, etapa 3).
// O AGC (etapa 0) leva qualquer ruído de fundo ao nível de uma música, e o threshold
// de onset é todo relativo: sem este gate, o fim de uma música (ruído do codec, reverb,
// plateia) vira nota. A referência é o nível da própria música, medido antes do AGC,
// então o gate não depende do volume escolhido pelo usuário.

export interface LoudnessGateConfig {
  /** Uma nota exige nível ≥ referência − gateDb. */
  gateDb: number;
  /** Queda da referência (dB/s) enquanto há música (quadro acima do gate). */
  releaseDbPerS: number;
  /** Queda da referência (dB/s) no silêncio. Lenta: só para recuperar de uma queda grande de volume. */
  silentReleaseDbPerS: number;
  /** Duração de um quadro (s). */
  frameS: number;
}

/** Referência = pico do nível dos quadros, com ataque instantâneo e queda em dB/s. */
export class LoudnessGate {
  private ref = 0;
  private readonly gate: number;
  private readonly release: number;
  private readonly silentRelease: number;

  constructor(cfg: LoudnessGateConfig) {
    const perFrame = (dbPerS: number) => Math.pow(10, (-dbPerS * cfg.frameS) / 20);
    this.gate = Math.pow(10, -cfg.gateDb / 20);
    this.release = perFrame(cfg.releaseDbPerS);
    this.silentRelease = perFrame(cfg.silentReleaseDbPerS);
  }

  /** Nível de referência atual (linear). */
  get reference(): number {
    return this.ref;
  }

  /** Atualiza a referência com o nível (rms linear, antes do AGC) do próximo quadro. */
  push(level: number): void {
    const decay = this.passes(level) ? this.release : this.silentRelease;
    this.ref = Math.max(level, this.ref * decay);
  }

  /** O nível está perto o bastante da música para valer como nota? */
  passes(level: number): boolean {
    return level >= this.ref * this.gate;
  }
}
