# Editor de pós-produção

Um painel local para refinar um vídeo feito em código antes de publicar. Ele mostra a prévia ao vivo, dá um volume para cada faixa de som, um volume e um início para cada fala, e permite ligar ou desligar as camadas visuais e mover os momentos da animação. Cada exportação vira uma versão nova; as anteriores não são apagadas.

## Abrir
Dê dois cliques em `abrir-editor.command`, na raiz do pacote, ou rode:
```
node editor/servidor.mjs
```
O editor abre em http://127.0.0.1:4850 e só aceita conexões desta máquina. Ele usa apenas o Node 20+, sem nenhum pacote npm.

- Por padrão, procura projetos em `videos/`. Para outras pastas, use `PROJETOS=/pasta1:/pasta2 node editor/servidor.mjs`.
- Para a prévia de estilos em WebGL, o editor usa o three.js da biblioteca Lemo-Opuscar, que deve estar em `~/lemo-opuscar`. Se ela estiver em outro lugar, use `LIB=/caminho`.

## O que dá para fazer
| Aba ou área | O que muda | Quando aparece |
|---|---|---|
| **Volumes** | um fader por faixa (voz, trilha e cada tipo de efeito), mais mudo (M), solo (S), medidor e volume geral | na hora, na prévia |
| **Falas** | o volume de cada fala e o segundo em que ela começa | o volume na hora; o início depois de "Atualizar som da prévia" |
| **Camadas visuais** | mostrar ou esconder cada camada (legendas, logo, assinatura…), com escala e posição | na hora (a prévia recarrega) |
| **Momentos** | os instantes-chave da animação, em segundos, com ↺ para voltar ao original | a imagem na hora; o som depois de "Atualizar som da prévia" |
| **Linha do tempo** | cenas, marcadores, falas e a onda de cada faixa; clique para ir a um ponto, arraste falas e marcadores, Ctrl + roda dá zoom | — |

Atalhos: espaço toca ou pausa; ← e → andam um quadro (com Shift, 1 s); Home volta ao início.

Os botões do topo:
- **Atualizar som da prévia** refaz as faixas de som.
- **Exportar com novo som** gera uma versão nova com a mesma imagem.
- **Exportar vídeo completo** renderiza imagem e som de novo.
- **Versões** abre um player com todas as versões.

Tudo é gravado em `<projeto>/edit.json`, e cada gravação guarda a anterior em `out/edit-historico/`.

Uma camada marcada como **obrigatória** (por exemplo, nome e CRM numa peça médica) pede confirmação antes de ser escondida.

## Vídeos feitos no passo a passo do painel
Os projetos de `videos/<id>/` que têm `cena/index.html`, `voz/voz.wav` e `som/` abrem direto, marcados como **[painel]**
na lista. A prévia é a própria cena (HyperFrames), e há três faixas: voz, efeitos e trilha. Os faders partem dos
volumes da última mixagem do projeto (`registro.md`) e cada frase da narração tem volume próprio.

**Exportar com novo som** refaz só o som, com o `mixar.py` do motor, sobre o último render (`video-vN.mp4`), e grava
`video-vN-editado-K.mp4`. Para mudar a imagem, renderize de novo pelo painel.

## O que um projeto precisa para abrir aqui
Os filmes no formato do Lemo-Opuscar ficam dentro da pasta de projetos e precisam ter:
1. **`index.html` e `events.json`.** A página expõe `window.render(t)`, `window.DUR`, `window.EV` e `window.READY`. É o padrão dos filmes do Lemo-Opuscar. Só com isso já existe prévia ao vivo.
2. **Faixas de som.** O `mix.py` grava `out/stems/<faixa>.m4a` e `out/stems/stems.json`, e aplica os volumes do `edit.json` no `out/mix.wav`. Pronto para copiar: `modelo/stems.py`.
3. **Camadas e momentos (opcional).** O `main.js` lê o `edit.json` antes de montar a cena e publica `window.EDITABLE`. Pronto para copiar: `modelo/ganchos.js`.
4. **`build.sh` com `MODE=stems|audio|full` e `OUT=`.** Pronto para copiar: `modelo/build.sh`.

## Limites desta versão
- A prévia não tem a compressão e o limitador do arquivo final. O volume relativo entre as faixas é o mesmo; o nível final é corrigido para −14 LUFS na exportação.
- Os estilos em WebGL tocam na prévia a cerca de 10 quadros por segundo, porque cada quadro é caro de desenhar. O som e o tempo continuam certos, e o vídeo exportado sai com 24 quadros por segundo.
- Nos vídeos do passo a passo do painel, a voz é uma tomada só: o início das frases não muda aqui, e a imagem (camadas e momentos) se muda no próprio painel.
- Não há desfazer dentro da tela. Para voltar atrás, use `out/edit-historico/` ou o ↺ de cada momento.
