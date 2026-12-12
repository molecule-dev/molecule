#!/usr/bin/env bash
set -euo pipefail

ffmpeg_dir="${RUNNER_TEMP:?set the CI temporary directory}/molecule-ffmpeg"
archive="$ffmpeg_dir/ffmpeg.tar.xz"
mkdir -p "$ffmpeg_dir"
curl --fail --silent --show-error --location --connect-timeout 15 --max-time 90 \
  --retry 2 --retry-max-time 135 --output "$archive" \
  https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v8.1.3-2/jellyfin-ffmpeg_8.1.3-2_portable_linux64-gpl.tar.xz
printf '%s  %s\n' 1df84d04c4322902dba81c290508cdf3d89524d210b9fe03154bea6c4e3bfbb6 "$archive" | sha256sum --check --status
tar -xJf "$archive" -C "$ffmpeg_dir" ffmpeg ffprobe
printf '%s\n' "$ffmpeg_dir" >> "${GITHUB_PATH:?set the CI path file}"
"$ffmpeg_dir/ffmpeg" -version | sed -n '1p'
"$ffmpeg_dir/ffprobe" -version | sed -n '1p'
