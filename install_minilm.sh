#!/bin/sh
# Optional. Run explicitly with sh from this directory after installing uv.
set -eu
umask 077
command -v uv >/dev/null || { echo "Install uv first." >&2; exit 1; }
base=https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41
parent="$HOME/.local/share/knowz-memory"
dest="$parent/minilm"
mkdir -p "$parent"
if [ ! -e "$dest" ]; then
  stage=$(mktemp -d "$parent/.install-XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  download() {
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 300 "$base/$1" -o "$stage/$2"
    python3 -c 'import hashlib,sys
if hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest()!=sys.argv[2]: sys.exit("Checksum mismatch")' "$stage/$2" "$3"
  }
  download tokenizer.json tokenizer.json be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037
  download onnx/model.onnx model.onnx 6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452
  uv venv --python 3.11 --relocatable "$stage/venv"
  uv pip install --python "$stage/venv/bin/python" onnxruntime==1.23.2 tokenizers==0.22.1 numpy==2.3.5
  python3 -c 'import os,sys; os.rename(*sys.argv[1:])' "$stage" "$dest"
  trap - EXIT
fi
printf '["ready"]' | "$dest/venv/bin/python" -I -B "$(dirname "$0")/encoder.py" >/dev/null
echo "MiniLM ready. Run hermes knowz-memory embeddings minilm in your chosen profile."
