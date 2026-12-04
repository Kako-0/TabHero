# 08 — Suíte de qualidade (`quality/`)

## Objetivo
Medir objetivamente a qualidade do analisador (04) e impedir regressões. O áudio passa pelo **mesmo `streamAnalyzer`**, em blocos de 128 amostras, simulando o tempo real em Node.

Três perguntas, cada uma com métricas próprias:
1. **As notas caem na hora certa?** (onset contra anotação)
2. **A mesma música gera a mesma partida?** (estabilidade: sem anotação)
3. **A pista faz sentido musical?** (coerência de pista: anotação com rótulo)

## Fora de escopo
Testar no navegador; medir a diversão (isso é o playtest, abaixo).

## Estrutura

```
quality/
  dataset/
    <id>/
      audio.wav            # mono ou estéreo, 44,1/48 kHz, ≤ 4 min
      onsets.txt           # um onset por linha: "<tempo s>[<tab><rótulo>]", anotado manualmente
      meta.json            # { title, artist, genre, license, sourceUrl, padRegions?: [[s,e]...] }
  run.ts                   # roda o analisador e calcula as métricas
  stability.ts             # variações de reprodução + comparação entre rodadas (puro)
  wav.ts                   # leitura de WAV → mono
  baseline.json            # métricas aceitas (commitado)
  report.md                # gerado; não commitado
```

## Dataset
- ~10 faixas com **licença livre** (CC-BY/CC0, ex.: Free Music Archive, ccMixter), cobrindo: rock, metal, EDM, pop, rap, acústico (violão), piano solo, jazz, vocal a cappella e ambient (caso difícil).
- Anotação de onsets com o Sonic Visualiser (camada de instantes, exportada como texto), revisada ouvindo com clicks sobrepostos.
- **Rótulo opcional** por onset (segunda coluna; o Sonic Visualiser exporta o *label* do instante): a fonte sonora dominante no ataque, de um vocabulário fixo: `kick`, `snare`, `hat`, `prato`, `baixo`, `voz`, `guitarra`, `piano`, `synth`, `outro`. Só é exigido nas faixas usadas pela coerência de pista (≥ 4 faixas; ver abaixo).
- `padRegions`: trechos sustentados (pads, notas longas) usados na métrica de sustain.
- Nenhum áudio protegido por direitos autorais no repositório. Se a licença não permitir redistribuição, o `meta.json` aponta o download e o `.wav` fica no `.gitignore`.

## Métricas (por faixa e agregadas)

| Métrica | Definição | Meta MVP |
| :--- | :--- | :--- |
| **F1 de onset** | Casamento 1-para-1 entre nota e onset anotado com tolerância de ±50ms (mesma lógica do `mir_eval.onset`) | ≥ 0,70 agregado |
| **Erro de tempo com sinal** | Média de `t_nota − t_anotado` dos pares casados | \|média\| ≤ 10ms; o valor alimenta `ANALYZER_OFFSET_S` |
| **Desvio do erro** | Desvio padrão do erro | ≤ 20ms |
| **Densidade** | Notas/s | 1–8, por faixa |
| **Distribuição por pista** | % de notas em cada pista | Agregado: cada pista entre 15% e 40%. Por faixa: só aviso (faixas de um registro só, como piano solo ou a cappella, podem se concentrar em 1–2 pistas legitimamente) |
| **Sustain falso** | Sustains que começam fora de `padRegions` / total de sustains | ≤ 30% |
| **Cobertura de sustain** | Fração de `padRegions` coberta por sustains | ≥ 50% |
| **Latência de decisão** | `procTime` de emissão − `t` da nota (p95) | ≤ 0,22s |

Essas métricas não detectam duas queixas do playtest: "nunca é a mesma partida" e "as pistas parecem aleatórias". A distribuição por pista mede o equilíbrio, não o sentido: os quartis do centroide (spec 04) a satisfazem por construção, mesmo com pistas aleatórias. Daí as duas seções a seguir.

### Estabilidade (`stability.ts`)
No jogo, a mesma música nunca chega idêntica ao analisador: muda o volume, o ponto de início, há seek, e o histórico (AGC, quartis de pista, filtros) depende do que veio antes. Cada faixa é tocada uma vez como **referência** (do início, ganho 1, blocos de 128) e de novo em cada **variação**. As notas são comparadas no tempo da música:

| Variação | O que simula | Janela comparada |
| :--- | :--- | :--- |
| `bloco-512` | Render quantum diferente | Após o blank |
| `ganho-6dB`, `ganho-20dB` | `video.volume` em 50% / 10% | Após o blank |
| `volume-meio` | Usuário baixa o volume para 25% na metade | Da metade em diante |
| `ruido-60dB` | Diferença mínima no sinal (proxy de codec/bitrate do YouTube) | Após o blank |
| `inicio` | Partida começa em 0:30 (¼ da faixa, se curta) | Início + blank |
| `seek-volta` | Toca até 1:00 (½), seek para 0:30 (¼); o AGC chega aquecido | Só o trecho após o seek, + blank |

Métricas por variação (agregadas somando contagens entre faixas):

| Métrica | Definição | Meta MVP (inicial) |
| :--- | :--- | :--- |
| **F1 de notas** | Casamento 1-para-1 entre as notas da referência e da variação, ±30ms, ignorando a pista | ≥ 0,95 |
| **Mesma pista** | Fração dos pares casados com a mesma pista | ≥ 0,90 |
| **Mesma pista após reaquecer** | Idem, só a partir de `LANE_WINDOW_S` depois do início da janela | Informativo: separa o transitório (histórico vazio) do desvio permanente |

Não precisa de anotação: roda em qualquer `.wav`, inclusive fora do dataset (`yarn quality arquivo.wav`), para investigar uma música do playtest.

**Primeira leitura** (faixa sintética de 90s: bateria + baixo + melodia, ataques bem separados): ≥ 97% em todas as variações. O analisador é estável em sinal limpo. Falta medir com música real (o dataset): se continuar alto, a variação percebida no jogo vem de fora do analisador (diferença real no áudio recebido, notas perdidas no caminho até a pista).

### Coerência de pista
Mede se o mesmo som cai na mesma tecla, o mínimo para a pista "seguir a música". Usa as faixas com rótulo no `onsets.txt`.

| Métrica | Definição | Meta MVP (inicial) |
| :--- | :--- | :--- |
| **Entropia de pista por rótulo** | Para cada rótulo com ≥ 10 onsets casados, entropia (bits) da distribuição de pistas das notas casadas a ele; média ponderada pelo número de notas | ≤ 1,0 bit (4 pistas uniformes = 2,0 bits) |
| **Pista dominante por rótulo** | Fração das notas do rótulo na pista mais frequente dele | Informativo |

Limite conhecido: mede consistência de timbre, não contorno melódico (subir de nota → pista à direita). Contorno exige anotação de altura (ou MIDI alinhado) e fica para depois do MVP.

## Execução
- `yarn quality` → roda todas as faixas, gera `report.md` (tabela por faixa + agregados + diff contra a baseline).
- `yarn quality a.wav b.wav` → roda arquivos avulsos (fora do dataset); gera o `report.md`, mas nunca falha. Hoje só a estabilidade. O WAV pode ser PCM inteiro ou float, mono ou estéreo (downmix por média, como o worklet).
- `yarn quality --update-baseline` → regrava `baseline.json` (só em PR que justifica a mudança).
- `yarn quality --sweep K=1.0:2.0:0.25` → varredura de parâmetros (para calibrar o analisador).
- **CI:** falha se o F1 agregado cair mais de 0,02 em relação à baseline, ou se alguma meta das tabelas (inclusive estabilidade e coerência de pista) for violada no agregado.
- Custo: a estabilidade toca cada faixa 8 vezes (referência + 7 variações), ~8s por 90s de áudio em Node. Com 10 faixas de ~3 min, ~3 min no total, acima do alvo de 2 min. Se passar, rodar as faixas em paralelo (`worker_threads`).

## Playtest
Checklist preenchido por música (`quality/playtest/<data>.md`):
- Dá para jogar do início ao fim?
- As notas seguem a música (ritmo e melodia)?
- O vídeo parece sincronizado com o som?
- Houve trechos frustrantes (densos demais, vazios demais, pistas aleatórias)? Em que minuto?
- Versão do analisador (hash do commit) e dispositivo de áudio (com fio / BT / alto-falante).

Os resultados do playtest guiam os ajustes, que são validados de novo pelas métricas antes do merge.

## Critérios de aceite
- [ ] Dataset com ≥ 10 faixas anotadas e licenças registradas.
- [ ] `yarn quality` roda em < 2 min localmente.
- [ ] Baseline inicial commitada no M1 com as metas da tabela atendidas (ou desvios justificados aqui).
- [x] Estabilidade implementada (`stability.ts`, `run.ts`) e testada (`tests/stability.test.ts`).
- [ ] Estabilidade medida no dataset, com as metas atendidas.
- [ ] ≥ 4 faixas com rótulos; coerência de pista implementada e medida.
- [ ] Métricas contra anotação (F1 de onset, erro, densidade, distribuição, sustain, latência) implementadas no `run.ts`.
