#!/usr/bin/env bash
set -euo pipefail

directory="${1:?Supply the model cache root}/Xenova/bge-small-en-v1.5"
base=https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/ea104dacec62c0de699686887e3f920caeb4f3e3
mkdir -p "$directory/onnx"
while read -r checksum file; do
  curl --fail --silent --show-error --location --retry 2 --max-time 90 \
    "$base/$file" -o "$directory/$file"
  printf '%s  %s\n' "$checksum" "$directory/$file" | sha256sum --check --status
done <<'MODEL_FILES'
fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350 config.json
d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66 tokenizer.json
9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3 tokenizer_config.json
828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35 onnx/model.onnx
MODEL_FILES
