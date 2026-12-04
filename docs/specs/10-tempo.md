# 10 — Tempo e grade (`src/analysis/tempo.ts`)

## Objetivo
Estimar o **BPM** e a **fase** da música em streaming, só com o passado, e usar a grade de batidas para **descartar onsets fracos fora do tempo**. Isso reduz as notas falsas sem mover nenhuma nota.

O período não precisa de futuro: o tempo de uma música é estável e 3–8s de passado bastam. Por isso a spec **não muda `DELAY_S`** nem o orçamento de lookahead da spec 04.

## Fora de escopo
- Mover notas para a grade (*snap*): a janela PERFECT é de 45ms, e uma grade 20ms errada estragaria notas que estavam certas. Fica para depois da suíte com anotação (08).
- Compasso, downbeat, quiálteras e swing (ver Riscos).
- Mostrar a batida na UI (linhas de compasso na pista).
- Flux por bandas e fase por PLL. Só entram se a suíte mostrar que o básico não basta.

## Interface

```ts
// src/analysis/tempo.ts
export interface TempoEstimate {
  bpm: number;
  period: number;      // s
  beat: number;        // procTime de uma batida recente, no tempo do pico do flux (sem ANALYZER_OFFSET_S)
  confidence: number;  // periodicidade do flux no período: ≈ 0 ruído, ≈ 1 metrônomo
}

export class TempoTracker {
  constructor(cfg: TempoConfig);
  push(flux: number, time: number): void; // flux do quadro e o procTime do centro dele
  reset(): void;                          // seek: descarta o histórico; o último BPM vira o prior
  readonly estimate: TempoEstimate | null; // null antes de TEMPO_MIN_S de material
}

export function gridDistance(est: TempoEstimate, t: number, subdivisions: number): number; // s

export class GridFilter {
  constructor(cfg: GridFilterConfig);
  reset(): void;
  /** Registra o onset; true = descartar. */
  reject(est: TempoEstimate | null, tPeak: number, strength: number): boolean;
}

// src/analysis/streamAnalyzer.ts (acréscimo à interface da spec 04)
export interface StreamAnalyzer {
  readonly tempo: TempoEstimate | null;
}
```

## Comportamento

### Entrada
O `streamAnalyzer` passa o **flux** de cada quadro (o mesmo da etapa 2 da spec 04) e o `procTime` do centro do quadro, assim que o quadro é calculado. Não espera o lookahead do onset.

### Estimativa do período (a cada `TEMPO_UPDATE_S`)
1. Janela: os últimos `TEMPO_WINDOW_S` (8s ≈ 689 quadros) de flux, suavizado por média de 3 quadros centrada. A média da janela é subtraída.
2. **Autocorrelação enviesada** (÷N) até o lag `4 · período máximo`. Como o viés reduz os lags longos, um período T pontua um pouco acima de 2T, o que ajuda a desempatar as oitavas.
3. Busca do período entre `TEMPO_MIN_BPM` e `TEMPO_MAX_BPM` (60–200), em passos de 0,05 quadro, com interpolação linear da autocorrelação. A precisão fica bem abaixo de 1 quadro (11,6ms).
   - Candidato só se a autocorrelação **no próprio período** for > 0. Sem essa regra, T/2 vencia T com só 3s de material (os múltiplos pares de T/2 são os de T).
   - **Pente:** pontuação = Σ r(m·τ), m = 1..4.
   - **Prior log-gaussiano:** × `exp(−½ (log₂(bpm / prior) / TEMPO_PRIOR_OCTAVES)²)`, com prior = `TEMPO_PRIOR_BPM` (120). É o que resolve o erro de oitava.
4. **Histerese:** um período a mais de 4% do atual só o substitui se vencer `TEMPO_SWITCH_UPDATES` (3) recálculos seguidos, **ou** se a confiança no período atual for menor que metade da do candidato. A segunda regra evita que um palpite inicial errado (confiança ≈ 0) fique preso.
5. **Confiança** = autocorrelação normalizada, sem o viés, no período escolhido: `r(τ)·N/(N−τ) / r(0)`, limitada a [0, 1].

### Fase
Para cada deslocamento φ ∈ [0, τ) (passo de 0,25 quadro), soma o flux suavizado em `último − φ − k·τ` (k = 0, 1, …), com peso que cai à metade a cada 2s de idade. O maior φ (refinado por interpolação parabólica) define `beat = procTime do último quadro − φ`. Como as batidas recentes pesam mais, a fase acompanha pequenas derivas do período.

### Grade (`GridFilter`)
No `onOnset`, depois do gate de nível e do `lanes.assign` (o histórico de pistas continua recebendo todos os onsets, como na spec 04), o onset é **descartado** se **todas** as condições valem:
- há estimativa com `confidence ≥ TEMPO_MIN_CONFIDENCE` (0,3);
- há ≥ 8 onsets no histórico de strength;
- o onset é **fraco**: `strength < TEMPO_WEAK_RATIO (0,25) · quartil superior` das strengths dos últimos 16 onsets;
- está **fora da grade**: `gridDistance(est, tPeak, TEMPO_SUBDIVISIONS) > TEMPO_GRID_TOL_S` (semicolcheias, 35ms).

A comparação usa `tPeak` (o tempo do pico do flux), não `t`, porque a fase também vem dos picos do flux.

**Por que "fraco" é relativo:** o `strength` da spec 04 é `(flux − thr)/thr`, relativo ao threshold adaptativo, e não ao volume. No sintético da grade, clicks de amplitude 0,12 saíram com strength ≈ 0,75, e os de 0,8 com ≈ 9. Um limiar absoluto não separaria os dois.

### `reset` e início de fluxo
`begin()` do analisador zera o `TempoTracker` e o `GridFilter`. O tracker guarda o último BPM como **centro do prior** (como o AGC, o tempo da música não muda com o seek). Até `TEMPO_MIN_S` (3s) de material novo, `estimate = null` e a grade não age. Na prática isso cobre o blank de 2s mais ~1s.

### Constantes (`CONFIG`)
| Constante | Valor | Papel |
| :--- | ---: | :--- |
| `TEMPO_WINDOW_S` | 8 | janela da autocorrelação |
| `TEMPO_MIN_S` | 3 | material mínimo para estimar |
| `TEMPO_UPDATE_S` | 0,5 | intervalo entre recálculos |
| `TEMPO_MIN_BPM` / `TEMPO_MAX_BPM` | 60 / 200 | faixa de busca |
| `TEMPO_PRIOR_BPM` / `TEMPO_PRIOR_OCTAVES` | 120 / 1 | prior contra erro de oitava |
| `TEMPO_SWITCH_UPDATES` | 3 | histerese |
| `TEMPO_MIN_CONFIDENCE` | 0,3 | abaixo disso a grade não filtra |
| `TEMPO_SUBDIVISIONS` | 4 | semicolcheias |
| `TEMPO_GRID_TOL_S` | 0,035 | distância máxima da grade |
| `TEMPO_WEAK_RATIO` | 0,25 | fraco = abaixo disso × quartil superior |

Todas ajustáveis pela suíte (08). Para desligar a grade: `TEMPO_MIN_CONFIDENCE = Infinity`.

## Erros e casos de borda
- **Silêncio** (`r(0) ≈ 0`): o recálculo é pulado e a estimativa anterior fica.
- **Ruído / música sem pulso:** confiança baixa (ruído branco: 0,19) → a grade não age.
- **Mudança de tempo:** a confiança no período antigo cai durante a transição. Assim que ela fica abaixo de metade da do novo, ou depois de 3 recálculos, troca. No sintético 100 → 130 BPM, a troca acontece em ≤ 6s.
- **Acima de ~180 BPM:** o prior escolhe a metade (200 → 100). A fase da semínima continua certa, e a grade de semicolcheias em 100 BPM equivale a colcheias em 200, então o filtro segue coerente.
- **Alocação:** os buffers são pré-alocados no construtor; o recálculo não aloca (worklet).

## Critérios de aceite
- [x] Metrônomo a 60/70/90/120/150/174 BPM: Acc1 (±4%) e fase ≤ 12ms em relação aos clicks.
- [x] 200 BPM: Acc2 (oitava aceita).
- [x] Ruído branco: confiança < `TEMPO_MIN_CONFIDENCE`.
- [x] Mudança de tempo 100 → 130: trava em 130 em ≤ 6s e não volta.
- [x] Seek: estimativa `null` logo depois do `reset` e de volta (Acc1) em ≤ `TEMPO_MIN_S` + `TEMPO_UPDATE_S`.
- [x] Grade: fracos fora do tempo descartados depois de travar; fortes e fracos **na** grade mantidos.
- [x] Testes da spec 04 inalterados (a grade não descarta nada nos sintéticos de lá).
- [x] Custo: pior bloco de 128 em Node igual com e sem o tempo (≈ 0,55ms × 0,60ms; ruído de medição), média ≈ 0,015ms.
- [ ] Suíte (08) com música real: Acc1 ≥ 70% / Acc2 ≥ 90% em faixas com BPM anotado e F1 de onset **não pior** que sem a grade. **Pendente:** dataset.
- [ ] CPU no worklet (Chrome) sem *glitch* no bloco do recálculo. **Pendente:** medir no `/watch`.

## Testes
`tests/tempo.test.ts`:
- **`TempoTracker` (flux sintético):** null antes de `TEMPO_MIN_S`; 60–165 BPM com Acc1, fase ≤ 1 quadro, confiança > 0,8; `reset` usa o último BPM como prior (180 BPM depois de 90 → 90).
- **No `streamAnalyzer` (áudio sintético):** metrônomos, 200 BPM (Acc2), ruído, mudança de tempo, seek, e o cenário da grade (forte na batida, fraco na semicolcheia, fraco a meia semicolcheia) comparado com a grade desligada.
- **`GridFilter`:** não age com < 8 onsets; forte fora fica, fraco fora sai, fraco na grade fica; confiança baixa ou `null` nunca descarta.

**Manual / suíte:** rodar `yarn quality` com e sem a grade (`TEMPO_MIN_CONFIDENCE: Infinity`) quando houver dataset, e anotar o BPM das faixas no `meta.json` (`bpm`).

## Riscos
1. **Quiálteras e swing:** a grade é binária (semicolcheias). Notas fracas em tercinas ou com swing forte caem fora dela e são descartadas. Mitigação, se a suíte mostrar perda: aceitar também a grade de tercinas (`period/3`, `period/6`).
2. **Calibração do `TEMPO_WEAK_RATIO` e da confiança:** os valores vieram de sintéticos. Em música comprimida o `strength` pode ser mais homogêneo, e então quase nada é "fraco": o filtro fica inofensivo, mas inútil. Calibrar na suíte.
3. **Rubato / ao vivo:** a confiança cai e a grade se desliga. Esse é o comportamento desejado, mas o limiar 0,3 precisa ser confirmado com música real.
4. **Mudança de tempo lenta** (accelerando): a histerese pode atrasar. Se aparecer, reduzir `TEMPO_WINDOW_S` para 6s.
