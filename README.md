<div align="center">

<img src="public/icons/icon-128.png" width="96" alt="Ícone do TabHero: quatro pistas coloridas com uma nota em cada" />

# TabHero

**Transforme qualquer vídeo do YouTube em um jogo de ritmo.**

Extensão para Chrome que escuta a música, gera as notas ao vivo<br/>e desenha a pista por cima do próprio player.

![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Licença MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-22c55e)

<img src="docs/images/demo.webp" width="720" alt="Animação de uma partida: notas coloridas descem por quatro pistas sobre o vídeo, com pontuação e combo subindo" />

</div>

## Como funciona para quem joga

1. Abra um vídeo em `youtube.com/watch` e clique no botão do TabHero na barra do player.
2. O vídeo volta ao início e começa a contagem 3-2-1.
3. Aperte a tecla da pista quando a nota cruzar a linha. Nas notas longas, segure até o fim da cauda.

Não há preparo nem download: as notas são geradas enquanto a música toca. Nenhum dado sai do navegador.

| | |
| :---: | :---: |
| <img src="docs/images/botao-jogar.png" alt="Botão do TabHero destacado na barra de controles do player" /> | <img src="docs/images/contagem.png" alt="Contagem regressiva sobre a pista vazia" /> |
| **Botão na barra do player** | **Contagem regressiva** |
| <img src="docs/images/partida.png" alt="Partida em andamento com uma nota longa sendo segurada na pista F" /> | <img src="docs/images/sustain.png" alt="Nota longa na pista J e acerto Perfect na pista K" /> |
| **Partida, com nota longa segurada** | **Nota longa chegando à linha** |
| <img src="docs/images/pausa.png" alt="Menu de pausa com os botões Continuar e Sair" /> | <img src="docs/images/resultado.png" alt="Tela de resultado com pontos, precisão, acertos e maior combo" /> |
| **Pausa** | **Resultado** |

<sub>Imagens da extensão rodando de verdade, com um jogador automático, sobre uma página de demonstração que imita a estrutura do player. O vídeo e a música foram sintetizados para as capturas.</sub>

## Controles

| Tecla | Ação |
| :---: | :--- |
| <kbd>D</kbd> <kbd>F</kbd> <kbd>J</kbd> <kbd>K</kbd> | Pistas 1 a 4: 🟢 🔴 🟡 🔵 |
| <kbd>Espaço</kbd> | Pausar e continuar |
| <kbd>Esc</kbd> | Pausar (em tela cheia, sai da tela cheia) |

Durante a partida, os atalhos do YouTube nessas teclas ficam desativados.

| Julgamento | Janela | Pontos |
| :--- | :--- | :--- |
| **Perfect** | até ±45 ms | 100 |
| **Good** | até ±90 ms | 50 |
| **Sustain** | a cada 100 ms segurando | 10 |

O multiplicador sobe a cada 10 acertos seguidos, até ×4.

## Instalação

O TabHero ainda não está na Chrome Web Store. Para usar, compile e carregue a extensão manualmente. É preciso ter Node.js 26.13 ou mais recente e Yarn 1.22.

```bash
git clone https://github.com/Kako-0/TabHero.git
cd TabHero
corepack enable            # ou: npm i -g yarn@1.22.22
yarn install
yarn build
```

Depois, no Chrome:

1. Abra `chrome://extensions` e ative o **Modo do desenvolvedor**.
2. Clique em **Carregar sem compactação** e escolha a pasta `dist/`.
3. Abra ou recarregue um vídeo do YouTube.

## Por dentro

O segredo é um atraso de 1,5 s. O analisador recebe o áudio na hora, mas o jogador vê e ouve tudo 1,5 s depois. É esse intervalo que permite mostrar a nota antes do som.

```mermaid
flowchart LR
    V["Vídeo do YouTube"] --> A["Analisador<br/>(AudioWorklet)"]
    V --> D["Áudio atrasado<br/>1,5 s"]
    V --> F["Quadros atrasados<br/>1,5 s"]
    A -->|notas| G["Jogo<br/>julgamento e pontos"]
    G --> C["Canvas sobre<br/>o player"]
    F --> C
    D --> S["Alto-falante"]
```

- **Quando há nota:** detecção de ataques por *spectral flux*, com uma grade de tempo que descarta notas fracas fora do ritmo.
- **Em qual pista:** sons tonais seguem a melodia (mais agudo, mais à direita); percussão é separada por timbre. Trechos repetidos tendem a repetir as pistas.
- **Sincronia:** áudio, vídeo, notas e teclas usam o relógio do `AudioContext`, com compensação da latência de saída.

## Limitações atuais

- Só funciona no Chrome para desktop, em páginas `youtube.com/watch`.
- Não há ajuste manual de latência. A sincronia foi testada apenas com fone sem fio de 2,4 GHz; em Bluetooth, as notas podem parecer fora do tempo.
- O vídeo precisa estar com som: mudo ou com volume zero, não há o que analisar.
- Outra extensão que capture o áudio do mesmo vídeo impede o início da partida.

## Documentação

| Quero… | Leia |
| :--- | :--- |
| Rodar, testar e contribuir | [Guia de desenvolvimento](docs/desenvolvimento.md) |
| Entender as decisões técnicas | [Arquitetura e stack](docs/arquitetura.md) |
| Ver o comportamento de cada módulo | [Especificações](docs/specs/README.md) |
| Navegar por tudo | [Índice da documentação](docs/README.md) |

## Licença

[MIT](LICENSE). O TabHero é um projeto independente, sem vínculo com o YouTube ou o Google.
