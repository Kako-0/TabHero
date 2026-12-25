# Documentação do TabHero

| Documento | Para quê |
| :--- | :--- |
| [README do projeto](../README.md) | Apresentação, instalação e controles |
| [Guia de desenvolvimento](desenvolvimento.md) | Ambiente, comandos, estrutura do código e testes |
| [Arquitetura e stack](arquitetura.md) | Decisões técnicas, motivos e alternativas descartadas |
| [Especificações](specs/README.md) | Contrato e critérios de aceite de cada módulo, milestones |

**Se dois documentos divergirem, vale a spec do módulo.**

## Specs por assunto

| Assunto | Specs |
| :--- | :--- |
| Base | [00 Visão geral e convenções](specs/00-visao-geral.md) · [09 Esqueleto do projeto](specs/09-esqueleto-projeto.md) |
| Áudio, vídeo e sincronia | [01 Grafo de áudio](specs/01-audio-graph.md) · [02 Relógio](specs/02-clock-sync.md) · [03 Vídeo atrasado](specs/03-video-delay.md) |
| Geração das notas | [04 Analisador](specs/04-analyzer.md) · [10 Tempo e grade](specs/10-tempo.md) · [11 Pistas musicais](specs/11-pistas-musicais.md) |
| Jogo e interface | [05 Gameplay](specs/05-gameplay.md) · [06 Integração com o YouTube](specs/06-youtube-integration.md) · [07 UI e renderização](specs/07-ui-render.md) |
| Qualidade | [08 Suíte de qualidade](specs/08-quality-suite.md) |

## Onde colocar coisas novas

- Comportamento de um módulo: na spec dele. Módulo novo: próxima spec numerada, incluída no [índice de specs](specs/README.md) e na tabela acima.
- Decisão que afeta vários módulos: em [arquitetura.md](arquitetura.md).
- Comandos e fluxo de trabalho: em [desenvolvimento.md](desenvolvimento.md).
- Imagens: em `images/`.
