"""Install immutable speech test assets outside the checkout. Requires Python 3.12."""

import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import wave

ROOT = Path(sys.argv[1]).resolve()
ROOT.mkdir(parents=True, exist_ok=True)
HF = "https://huggingface.co"
NEEDLE = f"{HF}/Cactus-Compute/needle3/resolve/d6c7d6a2e9655505e0f8e23339356dd1705900eb/wasm"
PARAKEET = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"


def matches(path, size, expected):
    if path.is_symlink() or not path.is_file() or path.stat().st_size != size:
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == expected


def fetch(name, url, size, digest):
    path = ROOT / name
    if not matches(path, size, digest):
        with tempfile.TemporaryDirectory(dir=ROOT) as temp:
            target = Path(temp) / name
            subprocess.run(
                ["curl", "-qfsSL", "--proto", "=https", "--proto-redir", "=https",
                 "--retry", "5", "--retry-all-errors", "--retry-delay", "3",
                 "--max-filesize", str(size), "--max-time", "600",
                 url, "-o", str(target)],
                check=True,
            )
            if not matches(target, size, digest):
                raise ValueError(f"{name} failed integrity check")
            target.replace(path)
    print(f"{digest}  {name}", flush=True)
    return path


audio = fetch(
    "jfk.wav",
    "https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/samples/jfk.wav",
    352078,
    "59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e",
)
with wave.open(str(audio), "rb") as source:
    if (source.getframerate(), source.getnchannels(), source.getsampwidth()) != (16000, 1, 2):
        raise ValueError("Expected 16 kHz mono PCM16")
    (ROOT / "jfk.pcm").write_bytes(source.readframes(source.getnframes()))

fetch(
    "whistle.cact",
    f"{HF}/Cactus-Compute/whistle/resolve/main/whistle.cact",
    16919407,
    "b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb",
)
fetch(
    "needle.wasm",
    f"{NEEDLE}/needle.wasm",
    930545,
    "7b73d09c17923bf81d6bdb82e19b3c343b8994f83d512ddec52eec9f6b029802",
)
fetch(
    "needle.js",
    f"{NEEDLE}/needle.js",
    62082,
    "a675c66f506a1b6f922d852c0cc0b82a843ce9d0fab6a80a408106f516df126f",
)
fetch(
    "whisper.bin",
    f"{HF}/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en-q5_1.bin",
    32166155,
    "c77c5766f1cef09b6b7d47f21b546cbddd4157886b3b5d6d4f709e91e66c7c2b",
)
archive = fetch(
    "parakeet.tar.bz2",
    f"https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/{PARAKEET}.tar.bz2",
    488140948,
    "45894326b0394a80b928be7f80dad937e94275acd0ebbd8de356c95f4d539f9d",
)
parts = {
    "decoder.int8.onnx": (11845274, "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5"),
    "encoder.int8.onnx": (42455691, "d3b34b1c10a55f1346d8d7d9ab20e162ecda65dc128c3eb46cc80580d5e126ec"),
    "encoder.int8.weights": (610897920, "20ae5418d9d0a91e0ebe711d1c308dc01b63995aa7e46da42ab2b4e53106e98f"),
    "joiner.int8.onnx": (6355277, "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98"),
    "tokens.txt": (93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
}
models = ROOT / "model"
models.mkdir(exist_ok=True)
needed = {name for name, info in parts.items() if not matches(models / name, *info)}
if needed:
    with tarfile.open(archive, "r|bz2") as bundle, tempfile.TemporaryDirectory(dir=ROOT) as temp:
        for member in bundle:
            name = Path(member.name).name
            if name not in needed or not member.isfile():
                continue
            if member.size != parts[name][0]:
                raise ValueError(f"Incorrect size for {name}")
            target = Path(temp) / name
            with bundle.extractfile(member) as source, target.open("wb") as dest:
                shutil.copyfileobj(source, dest)
            if not matches(target, *parts[name]):
                raise ValueError(f"{name} failed integrity check")
            target.replace(models / name)
            needed.remove(name)
    if needed:
        raise ValueError(f"Missing files: {sorted(needed)}")
