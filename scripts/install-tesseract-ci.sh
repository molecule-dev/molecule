#!/usr/bin/env bash
set -euo pipefail

has_english_tesseract() {
  command -v tesseract >/dev/null && tesseract --list-langs 2>/dev/null | grep -Fx eng >/dev/null
}

if has_english_tesseract; then
  exit 0
fi

apt=(sudo apt-get -o Acquire::Retries=3)
packages=(tesseract-ocr tesseract-ocr-eng)
if ! "${apt[@]}" update || ! "${apt[@]}" install -y --no-install-recommends "${packages[@]}"; then
  # Some hosted images only expose their image-tooling repository to APT.
  # Use the distribution's signed archives for this install if needed.
  source /etc/os-release
  if [[ "$ID" != ubuntu || ! "$VERSION_CODENAME" =~ ^[a-z]+$ ]]; then
    printf '%s\n' 'Tesseract requires the Ubuntu package archives on this runner.' >&2
    exit 1
  fi
  list=$(mktemp)
  trap 'rm -f -- "$list"' EXIT
  keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
  test -r "$keyring"
  printf 'deb [signed-by=%s] https://archive.ubuntu.com/ubuntu %s main universe\n' \
    "$keyring" "$VERSION_CODENAME" "$keyring" "$VERSION_CODENAME-updates" > "$list"
  printf 'deb [signed-by=%s] https://security.ubuntu.com/ubuntu %s-security main universe\n' \
    "$keyring" "$VERSION_CODENAME" >> "$list"
  apt+=(-o "Dir::Etc::sourcelist=$list" -o Dir::Etc::sourceparts=-)
  "${apt[@]}" -o APT::Update::Error-Mode=any update
  "${apt[@]}" install -y --no-install-recommends "${packages[@]}"
fi

has_english_tesseract
