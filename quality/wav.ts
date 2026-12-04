// Leitura de WAV (PCM inteiro ou float, mono ou multicanal) → mono Float32 em [-1, 1].
import { readFileSync } from "node:fs";
import wavefile from "wavefile";

const { WaveFile } = wavefile;

export function loadWavMono(path: string): { signal: Float32Array; sr: number } {
  const wav = new WaveFile(readFileSync(path));
  // Copia os campos antes da conversão: `toBitDepth` recria o `fmt` e zera o objeto antigo
  // (com a referência antiga, todo WAV PCM inteiro saía com sampleRate = 0).
  const { sampleRate, numChannels, bitsPerSample, audioFormat } = wav.fmt as {
    sampleRate: number;
    numChannels: number;
    bitsPerSample: number;
    audioFormat: number;
  };
  if (bitsPerSample !== 32 || audioFormat !== 3) wav.toBitDepth("32f");
  const raw = wav.getSamples(false, Float32Array) as unknown as Float32Array | Float32Array[];
  const chans = numChannels > 1 ? (raw as Float32Array[]) : [raw as Float32Array];
  const n = chans[0]!.length;
  const signal = new Float32Array(n);
  // Downmix por média, como o worklet.
  for (const ch of chans) for (let i = 0; i < n; i++) signal[i]! += ch[i]! / chans.length;
  return { signal, sr: sampleRate };
}
