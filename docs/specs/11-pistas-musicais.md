# 11 — Pistas musicais (`src/analysis/melody.ts`, `src/analysis/repetition.ts`)

## Objetivo
Fazer a escolha da pista **seguir a música** e não só o timbre. A quantidade de notas não muda; muda **onde** cada nota cai:
1. **Nota tonal** (tem altura clara: voz, guitarra, piano, baixo com harmônicos) → a pista segue o **contorno melódico**: subiu → direita, desceu → esquerda, mesma nota → mesma pista.
2. **Nota percussiva** (bumbo, caixa sem corpo, chimbal, ruído) → a pista continua vindo do **timbre** (centroide, spec 04): bumbo à esquerda, chimbal à direita.
3. **Trecho repetido** (o refrão de novo, um riff em loop) → as **mesmas pistas** da vez anterior.

**Motivo:** com o centroide do mix (spec 04), a pista refletia sobretudo a bateria. Quem acompanhava a melodia via pistas aleatórias, e o mesmo trecho mudava de padrão porque os quartis seguiam o histórico.

## Fora de escopo
- Separação de fontes por ML (Demucs, Spleeter): pesada demais para o worklet e pediria mais `DELAY_S`.
- Acordes (várias pistas ao mesmo tempo) e escolha de qual instrumento seguir.
- Compasso real (downbeat): a repetição assume 4/4 (`REPEAT_BEATS_PER_BAR`).

## Interface

```ts
// melody.ts
export class PitchSalience {
  constructor(sampleRate: number, fftSize: number, cfg?: SalienceConfig);
  detect(mag: Float64Array): { pitch: number /* MIDI */; tonality: number };
}
export class ContourLanes {
  constructor(cfg: { windowS: number; maxGapS: number; sameSemitones: number });
  reset(): void;
  /** `pool`: alturas que definem os quartis no lugar do histórico (trecho repetido). */
  assign(t: number, pitch: number, pool?: readonly number[]): { lane: Lane; alt: Lane };
  constrain(t: number, pitch: number, lane: Lane): Lane; // regra de contorno
  noteEmitted(t: number, pitch: number, lane: Lane): void;
}

// repetition.ts
export class RepeatMemory {
  constructor(cfg: RepeatConfig);
  reset(): void;
  noteEmitted(n: NoteRecord): void;              // { t, lane, tonal, pitch, centroid }
  find(est: TempoEstimate | null, cur: NoteFeatures): RepeatMatch | null; // { lag, lane, bar }
  pitchesIn(from: number, to: number, out: number[]): number[];
}
```

A interface pública do `streamAnalyzer` (spec 04) não muda.

## Comportamento

### 1. Altura predominante (`PitchSalience`, todo quadro)
Sobre o espectro de magnitude que o analisador já calcula (FFT 2048, 22.050 Hz):
1. `L = log(1 + 10·|X|)` até 5,5 kHz; **branqueamento**: `W = max(0, L − média local ±6 bins)`. Só os picos contam: ruído e ataques largos somem.
2. Candidatos de E2 (MIDI 40, 82 Hz) a E8 (MIDI 112) em passos de ⅓ de semitom. Saliência = `Σ 0,84^(h−1) · W(h·f0)` (até 10 harmônicos, pico em ±1 bin).
3. **Regras contra erros clássicos** (vieram de falhas nos sintéticos):
   - **Pico na fundamental** (≥ 25% do maior pico): sem ela, um grave vencia somando harmônicos (905 Hz era escolhido para um tom de 4,5 kHz, pelo 5º harmônico).
   - **Harmonicidade:** a saliência é multiplicada por `√(harmônicos presentes)` (≥ 10% do maior pico). Sem isso, a varredura do bumbo (~150 Hz, uma senoide alta) vencia uma nota de melodia.
   - **≥ 2 harmônicos presentes** para ser tonal: uma senoide isolada (bumbo, sub) não é melodia.
   - **Máximo na borda da faixa** → não tonal (a altura real está fora).
4. `tonality` = melhor saliência ÷ média de todos os candidatos. Nos sintéticos: ruído, click e chimbal ficam em 2,2–2,8; caixa com corpo em 5,4; notas tonais em 6,8 ou mais, mesmo com bateria ou baixo por baixo.

Custo: ~0,03ms por quadro. Média do bloco de 128 em Node passou de 0,015 para 0,035ms (1,3% do orçamento).

### 2. Tonal ou percussiva (no onset)
Mediana de `tonality` e de `pitch` em 4 quadros a partir de meia janela depois do onset (janelas já todas depois do ataque). É tonal se a mediana ≥ `MELODY_TONALITY_MIN` (4). O lookahead do analisador passa a ser no mínimo `meia janela + 4` quadros (já era 13).

### 3. Pista da nota tonal (`ContourLanes`)
1. Alturas **arredondadas ao semitom**. Sem isso, uma nota exatamente no limite de um quartil mudava de pista por centésimos de semitom (ruído da medida).
2. Pista base = quartil da altura entre as alturas recentes (`MELODY_WINDOW_S` = 8s; com < 8 alturas, limites fixos G3/E4/C5). Num trecho repetido, os quartis vêm de outro conjunto (ver §5).
3. **Contorno** em relação à nota tonal emitida anterior, se ela tiver ≤ `MELODY_MAX_GAP_S` (2s):
   - mesma nota (|Δ| < `MELODY_SAME_SEMITONES`) → mesma pista;
   - subiu e a pista não está à direita → anterior + 1 (satura em 3); desceu → espelhado;
   - **salto proporcional:** |Δ| ≤ 2,5 semitons → anda no máximo 1 pista; ≤ 5,5 → 2; maior → livre. Sem isso, 1 semitom podia atravessar o braço.
4. Não há "dobra de oitava": tratar saltos de 12 semitons como a mesma nota fazia uma oitava real (fim de uma seção em C5, início da próxima em C4) grudar o compasso inteiro na pista 3. Com as regras do §1, o erro de oitava ficou raro.

### 4. Pista da nota percussiva
A mesma da spec 04 (quartis do centroide, anti-jackhammer). O histórico do centroide agora só recebe notas percussivas.

### 5. Repetição (`RepeatMemory`)
Só age com tempo confiável (spec 10, `confidence ≥ TEMPO_MIN_CONFIDENCE`). Guarda as notas emitidas dos últimos `REPEAT_MEMORY_S` (40s).
1. **Casamento:** para k = 1..`REPEAT_MAX_BARS` compassos atrás (compasso = 4 batidas), procura a nota **compatível** mais próxima de `t − k·compasso` (tolerância de 60ms + 0,5% do lag, para absorver o erro do período). Compatível = as duas tonais com a mesma altura (< 0,6 semitom), ou as duas percussivas com centroide a menos de ×1,5. Essa nota define o lag exato.
2. **Contexto:** as notas das últimas 2 batidas (ou de 1 compasso, se forem menos de `REPEAT_MIN_CONTEXT` = 3) precisam ter par compatível no mesmo lag (±35ms). Similaridade = casadas ÷ max(notas no contexto, notas no trecho anterior) ≥ `REPEAT_MIN_SIMILARITY` (0,75). Vale a ocorrência **mais recente** que passa.
3. **O que se reaproveita:**
   - **Tonal:** os quartis de altura passam a vir das alturas de **1 compasso da ocorrência anterior, a partir da nota correspondente**. Num riff que se repete, isso é um ciclo inteiro dele. O contorno (§3.3) continua valendo.
   - **Percussiva:** copia a pista da nota correspondente.

**Por que não copiar a pista também nas tonais (decisão medida):** copiar a pista deixava cada partida internamente consistente, mas a primeira variante de um riff se perpetuava pela música toda. Qual variante vinha primeiro dependia de onde a partida começou. Na faixa sintética (A A A A B B A A C C A A B B A A A A):

| Estratégia | `inicio` (mesma pista) | Repetição (emenda) | Compassos iguais ao padrão do riff |
| :--- | ---: | ---: | ---: |
| Centroide (spec 04/10) | 88,8% | 89,7% | — |
| Só contorno | 96,8% | 100% | 8/17 |
| Contorno + copiar a pista | 84,0% | 88,2% | 11/17 |
| Contorno + alturas de ±1 compasso | 95,2% | 97,1% | 9/17 |
| **Contorno + alturas de 1 compasso a partir da nota (adotado)** | **93,6%** | **94,1%** | **12/17** |

O mesmo riff dá o mesmo conjunto de alturas, e portanto as mesmas pistas, qualquer que seja o caminho até ele. As variantes que sobram ficam no **primeiro compasso depois de uma troca de seção**, que ainda não tem contexto.

### 6. `reset` e início de fluxo
`begin()` zera `ContourLanes` e `RepeatMemory` (um seek pula para outro trecho; a memória do trecho anterior não vale).

### Constantes (`CONFIG`)
| Constante | Valor | Papel |
| :--- | ---: | :--- |
| `MELODY_TONALITY_MIN` | 4 | limiar tonal/percussivo |
| `MELODY_WINDOW_S` | 8 | histórico de alturas dos quartis |
| `MELODY_MAX_GAP_S` | 2 | idade máxima da nota anterior para o contorno |
| `MELODY_SAME_SEMITONES` | 0,6 | "mesma nota" |
| `REPEAT_MAX_BARS` | 8 | maior distância de repetição |
| `REPEAT_BEATS_PER_BAR` | 4 | 4/4 |
| `REPEAT_CONTEXT_BEATS` | 2 | contexto comparado |
| `REPEAT_MIN_CONTEXT` | 3 | notas mínimas no contexto |
| `REPEAT_MIN_SIMILARITY` | 0,75 | `Infinity` desliga a memória |
| `REPEAT_TOL_S` | 0,035 | tolerância do contexto |
| `REPEAT_SAME_CENTROID_RATIO` | 1,5 | percussivas "iguais" |
| `REPEAT_MEMORY_S` | 40 | histórico guardado |

Para voltar ao comportamento da spec 04 (só centroide): `MELODY_TONALITY_MIN: Infinity` e `REPEAT_MIN_SIMILARITY: Infinity`.

## Erros e casos de borda
- **Graves:** 1 bin = 10,8 Hz ≈ 1 semitom em 180 Hz. Tons harmônicos acertam (os harmônicos refinam), mas uma senoide pura grave erra até 1 semitom. Como ela é classificada como percussiva, isso não afeta a pista.
- **Chimbal sobre uma nota sustentada:** o onset é tonal com a altura da nota que ainda soa, então cai na mesma pista dela, como uma "nota repetida".
- **4 pistas para mais de 4 alturas:** o contorno satura nas bordas (64 → 67 podem ficar as duas na pista 3). A direção nunca é invertida.
- **Seção que entra:** o 1º compasso não tem contexto de repetição e é decidido pelo histórico. Só depois disso os quartis passam a vir da ocorrência anterior.
- **Música sem tempo confiável** (rubato, ambiente): a memória não age, e só o contorno (ou o timbre) vale.

## Critérios de aceite
- [x] Saliência: tons harmônicos de 110 Hz a 1,76 kHz ± ½ semitom; senoides agudas sem erro de sub-harmônico; bumbo, chimbal, click e ruído não tonais; melodia em 440 Hz predomina sobre bumbo, chimbal e baixo.
- [x] Contorno: direção da pista = direção da altura em 100% dos pares de notas da melodia do sintético (saturação aceita); grau conjunto anda ≤ 1 pista.
- [x] Repetição: compassos A depois do aquecimento idênticos (inclusive depois do B); sem a memória, o A depois do B sai diferente.
- [x] Só bateria: bumbo à esquerda do chimbal e o mesmo padrão a cada compasso.
- [x] Testes das specs 04 e 10 inalterados (escada de tons, determinismo entre blocos de 128 e 1024).
- [x] Suíte (faixa sintética de 38s): todas as metas de estabilidade e repetição atendidas (`inicio`/`seek-volta` 93,6%, repetição 94,1%).
- [ ] Suíte com música real: coerência de pista (entropia por rótulo, spec 08) e repetição ≥ 90%. **Pendente:** dataset.
- [ ] Playtest: "as pistas seguem a música?" (spec 08). **Pendente.**
- [ ] CPU no worklet (Chrome). **Pendente:** medir no `/watch`.

## Testes
- `tests/melody.test.ts`: `PitchSalience` (quadros sintéticos), `ContourLanes`, `RepeatMemory` e o analisador com uma música sintética (melodia em colcheias com 6 harmônicos, bumbo nos tempos 1 e 3, chimbal no contratempo; forma A A A A B B A A) e só bateria.
- `tests/stability.test.ts`: `evaluateRepetition` com um riff repetido.
- **Suíte (08):** seção "Repetição" do relatório: emenda um trecho de 20s do meio da faixa logo depois dele mesmo e compara as duas passadas, com e sem a memória.

## Riscos
1. **Mix real é muito mais denso** que os sintéticos: voz + guitarras + teclado. A "altura predominante" pode pular entre instrumentos e o contorno virar ruído. Medir com a coerência por rótulo (spec 08) e com playtest. Plano B: HPSS (filtro de mediana harmônico/percussivo) antes da saliência.
2. **Limiar tonal (4) calibrado em sintéticos.** Em mixes densos a tonalidade cai. Se quase tudo virar percussivo, o jogo volta ao comportamento da spec 04; se quase tudo virar tonal, a bateria entra no contorno.
3. **Compasso diferente de 4/4** (valsa, 6/8): a repetição procura em múltiplos de 4 batidas. Repetições de 3 batidas só são achadas em múltiplos comuns (12 batidas = 3 compassos de 4).
4. **Métrica de repetição por emenda:** 20s = 10 compassos a 120 BPM, além de `REPEAT_MAX_BARS`. A 2ª passada não pode reaproveitar a 1ª e usa repetições mais próximas, por isso "sem memória" pode ficar acima de "com memória" nessa métrica. Ela mede estabilidade; a coerência interna (compassos iguais) ainda não tem métrica automática em música real.
