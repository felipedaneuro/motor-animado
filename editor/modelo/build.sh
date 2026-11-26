#!/bin/sh
# Modelo de build.sh para um projeto que abre no editor de pós-produção (copie para a pasta do projeto e ajuste NOME).
#   MODE=full  (padrão) eventos → imagem → som (+ faixas) → master
#   MODE=audio eventos → som (+ faixas) → master, reaproveitando out/video.mp4 (só volumes ou falas mudaram)
#   MODE=stems eventos → som (+ faixas), sem master (o "Atualizar som da prévia" do editor)
#   OUT=<nome>.mp4 a saída; sem OUT, usa o próximo NOME-vN.mp4 livre (nunca grava por cima)
# Precisa da biblioteca Lemo-Opuscar (LIB) para events.mjs, video.mjs e mux.sh.
set -e
NOME=meu-video
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=${LIB:-$HOME/lemo-opuscar}; export LIB
MODE=${MODE:-full}
if [ -z "$OUT" ]; then n=1; while [ -e "$HERE/$NOME-v$n.mp4" ]; do n=$((n+1)); done; OUT="$NOME-v$n.mp4"; fi
cd "$LIB"
echo "[1] eventos"; node core/render/events.mjs "$HERE" --size 1080x1920
[ "$MODE" = "full" ] && { echo "[2] imagem"; node core/render/video.mjs "$HERE" --fps 24 --workers 4 --size 1080x1920 --out "$HERE/out/video.mp4"; }
echo "[3] som"; "$LIB/.venv/bin/python" "$HERE/mix.py"
[ "$MODE" = "stems" ] && { echo "pronto: faixas atualizadas"; exit 0; }
echo "[4] master"; sh core/render/mux.sh "$HERE/out/video.mp4" "$HERE/out/mix.wav" "$HERE/$OUT" 24 0
echo "pronto: $OUT"
