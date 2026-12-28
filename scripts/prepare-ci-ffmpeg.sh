#!/usr/bin/env bash
set -euo pipefail

ffmpeg_dir="${RUNNER_TEMP:?set the CI temporary directory}/molecule-ffmpeg"
archive="$ffmpeg_dir/ffmpeg.tar.xz"
mkdir -p "$ffmpeg_dir"

install_apt_ffmpeg() {
  apt=(sudo apt-get -o Acquire::Retries=3)
  if ! "${apt[@]}" update || ! "${apt[@]}" install -y --no-install-recommends ffmpeg; then
    source /etc/os-release
    if [[ "$ID" != ubuntu || ! "$VERSION_CODENAME" =~ ^[a-z]+$ ]]; then
      printf '%s\n' 'FFmpeg fallback requires Ubuntu package archives on this runner.' >&2
      return 1
    fi
    list=$(mktemp)
    trap 'rm -f -- "$list"' RETURN
    keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
    test -r "$keyring"
    printf 'deb [signed-by=%s] https://archive.ubuntu.com/ubuntu %s main universe\n' \
      "$keyring" "$VERSION_CODENAME" "$keyring" "$VERSION_CODENAME-updates" > "$list"
    printf 'deb [signed-by=%s] https://security.ubuntu.com/ubuntu %s-security main universe\n' \
      "$keyring" "$VERSION_CODENAME" >> "$list"
    apt+=(-o "Dir::Etc::sourcelist=$list" -o Dir::Etc::sourceparts=-)
    "${apt[@]}" -o APT::Update::Error-Mode=any update
    "${apt[@]}" install -y --no-install-recommends ffmpeg
  fi
  ffmpeg -version | sed -n '1p'
  ffprobe -version | sed -n '1p'
}

if curl --fail --silent --show-error --location --connect-timeout 15 --max-time 90 \
  --retry 4 --retry-delay 5 --retry-all-errors --retry-max-time 180 --output "$archive" \
  https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v8.1.3-2/jellyfin-ffmpeg_8.1.3-2_portable_linux64-gpl.tar.xz; then
  printf '%s  %s\n' 1df84d04c4322902dba81c290508cdf3d89524d210b9fe03154bea6c4e3bfbb6 "$archive" | sha256sum --check --status
  tar -xJf "$archive" -C "$ffmpeg_dir" ffmpeg ffprobe
  printf '%s\n' "$ffmpeg_dir" >> "${GITHUB_PATH:?set the CI path file}"
  "$ffmpeg_dir/ffmpeg" -version | sed -n '1p'
  "$ffmpeg_dir/ffprobe" -version | sed -n '1p'
else
  printf '%s\n' 'Primary FFmpeg release download failed; falling back to Ubuntu signed ffmpeg package.' >&2
  install_apt_ffmpeg
fi
