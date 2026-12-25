# Guia de desenvolvimento

## Ambiente

- Node.js 26.13 ou mais recente (`.nvmrc`)
- Yarn Classic 1.22.22. Não use `npm install`: o lockfile é o `yarn.lock`.

```bash
corepack enable            # ou: npm i -g yarn@1.22.22
yarn install
yarn dev
```

Com o `yarn dev` rodando, carregue a pasta `dist/` em `chrome://extensions` (**Modo do desenvolvedor** → **Carregar sem compactação**). O build de dev liga os logs com prefixo `[TabHero]` no console da página do YouTube.

## Comandos

| Comando | O que faz |
| :--- | :--- |
| `yarn dev` | Worklet em watch e servidor do Vite (porta 5173) |
| `yarn build` | Worklet, checagem de tipos e build de produção em `dist/` |
| `yarn zip` | Build e pacote `tabhero-<versão>.zip` (precisa do `zip` instalado) |
| `yarn test` / `yarn test:watch` | Testes unitários (Vitest) |
| `yarn typecheck` | Tipos da extensão e do worklet |
| `yarn lint` / `yarn format` | ESLint / Prettier |
| `yarn quality` | Suíte de qualidade do analisador sobre `quality/dataset/` |
| `yarn quality musica.wav` | A mesma suíte em arquivos avulsos; gera `quality/report.md` |
| `yarn licenses:check` | Confere as licenças das dependências de produção |

A CI roda lint, tipos, testes, licenças, qualidade e build a cada push e pull request.

## Estrutura do código

| Pasta | Conteúdo | Spec |
| :--- | :--- | :--- |
| `src/analysis/` | Análise do áudio: ataques, tempo, pistas, sustain | [04](specs/04-analyzer.md), [10](specs/10-tempo.md), [11](specs/11-pistas-musicais.md) |
| `src/worklet/` | `AudioWorklet` que executa o analisador | [04](specs/04-analyzer.md) |
| `src/content/` | Grafo de áudio, relógio, vídeo atrasado e integração com o YouTube | [01](specs/01-audio-graph.md), [02](specs/02-clock-sync.md), [03](specs/03-video-delay.md), [06](specs/06-youtube-integration.md) |
| `src/content/game/` | Estados, julgamento, pontuação e desenho no canvas | [05](specs/05-gameplay.md), [07](specs/07-ui-render.md) |
| `src/content/ui/` | Telas em React, dentro de Shadow DOM | [07](specs/07-ui-render.md) |
| `src/shared/` | Configuração, tipos, textos e log | [00](specs/00-visao-geral.md) |
| `quality/` | Suíte de qualidade em Node | [08](specs/08-quality-suite.md) |
| `tests/` | Testes unitários | — |

## Regras do projeto

- `src/analysis/` é puro: sem DOM nem APIs de áudio, porque roda no worklet e em Node.
- Seletores e detalhes do DOM do YouTube ficam só em `src/content/youtube.ts`.
- Textos visíveis ficam em `src/shared/strings.ts`, em pt-BR.
- Dependências: só licenças MIT, Apache-2.0, BSD ou ISC.
- Mudou o comportamento de um módulo? Atualize a spec no mesmo PR.

As convenções completas estão na [spec 00](specs/00-visao-geral.md).
