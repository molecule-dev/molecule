#!/usr/bin/env bash
set -euo pipefail

directory="${1:?Supply the model cache root}/onnx-community/embeddinggemma-2-ONNX"
base=https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0
mkdir -p "$directory/onnx"
while read -r checksum file; do
  if ! test -f "$directory/$file" ||
    ! printf '%s  %s\n' "$checksum" "$directory/$file" | sha256sum --check --status; then
    curl --fail --silent --show-error --location --retry 2 --max-time 120 \
      "$base/$file" -o "$directory/$file"
    printf '%s  %s\n' "$checksum" "$directory/$file" | sha256sum --check --status
  fi
done <<'MODEL_FILES'
8d011bfe08b5e345bbe0b81e5c6fd02c381920b345b986047bc2a33ce7b90d1d config.json
17bd5d6e9364ca49a534e1502076593317c298d4a663623091ed45388f004874 tokenizer_config.json
168f6a08522f3ce5dea596d94d003af2fd691742d4f41fe1f9d8cce76bfbf69c processor_config.json
9344893f8d0573a46ebb2ca54c03f56d044cea194c8dcfb1f4d652240ac21daa preprocessor_config.json
4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4 tokenizer.json
d06edd601f851c633a2519304cbeb8dc6170d7ceb61b436625c17fb9b6e74953 onnx/model_quantized.onnx
278a7ff1248c3618e4bd11a607fc54f7bdc7778854230f3956d3f86bd9db4f3b onnx/model_quantized.onnx_data
04a9a9094ba76fb169e4c69be45a4b621580188654d6be59eab860eadcd42d3c onnx/audio_encoder_quantized.onnx
aa6361d898e1f1d6303f8dd2b5fabf4fd3629e15fd709e9cb06ac5cb9416a030 onnx/audio_encoder_quantized.onnx_data
bb0de2df53a2448a32dc7908a187c168c8afd514d4d6f674f7f46024875fa4e3 onnx/vision_encoder_quantized.onnx
3dabd69c0a36e9a8771ad82030dde74daa5a0e02b7047a5d3f3382b1137bab89 onnx/vision_encoder_quantized.onnx_data
MODEL_FILES
