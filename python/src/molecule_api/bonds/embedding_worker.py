"""Isolated ONNX inference worker for local text embeddings."""

import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Literal, TypedDict

type Pooling = Literal["cls", "mean", "none", "sentence"]


class ModelProcessConfig(TypedDict):
    model: str
    filename: str
    local_path: str | None
    cache_dir: str | None
    allow_remote: bool
    pooling: Pooling
    normalize: bool
    threads: int


def _artifact_dir(config: ModelProcessConfig) -> Path:
    if local_path := config["local_path"]:
        root = Path(local_path).expanduser()
        for candidate in (root / config["model"], root):
            if (candidate / "tokenizer.json").is_file() and (
                candidate / config["filename"]
            ).is_file():
                return candidate
        if not config["allow_remote"]:
            raise FileNotFoundError(
                "The configured local model directory does not contain the required files"
            )
    from huggingface_hub import snapshot_download

    filename = config["filename"]
    return Path(
        snapshot_download(
            repo_id=config["model"],
            cache_dir=config["cache_dir"],
            local_files_only=not config["allow_remote"],
            allow_patterns=[
                filename,
                f"{filename}_data*",
                "tokenizer.json",
                "tokenizer_config.json",
                "config.json",
            ],
        )
    )


def _json_object(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


class _Model:
    def __init__(self, config: ModelProcessConfig) -> None:
        import onnxruntime as ort
        from tokenizers import Tokenizer

        directory = _artifact_dir(config)
        tokenizer_config = _json_object(directory / "tokenizer_config.json")
        model_config = _json_object(directory / "config.json")
        self._tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
        token = tokenizer_config.get("pad_token", "[PAD]")
        if isinstance(token, dict):
            token = token.get("content", "[PAD]")
        padding_id = self._tokenizer.token_to_id(token)
        if padding_id is None:
            padding_id = model_config.get("pad_token_id", 0)
        self._tokenizer.enable_padding(
            pad_id=padding_id or 0,
            pad_token=token,
            direction=tokenizer_config.get("padding_side", "right"),
        )
        maximum = tokenizer_config.get(
            "model_max_length", model_config.get("max_position_embeddings")
        )
        if type(maximum) is int and 0 < maximum < 2_147_483_647:
            self._tokenizer.enable_truncation(
                max_length=maximum,
                direction=tokenizer_config.get("truncation_side", "right"),
            )

        options = ort.SessionOptions()
        options.intra_op_num_threads = config["threads"]
        options.inter_op_num_threads = 1
        self._session = ort.InferenceSession(
            str(directory / config["filename"]),
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )
        self._inputs = {item.name for item in self._session.get_inputs()}
        self._media_widths = {
            item.name: item.shape[1]
            for item in self._session.get_inputs()
            if item.name in ("image_features", "audio_features", "video_features")
        }
        names = {item.name for item in self._session.get_outputs()}
        candidates = (
            ("sentence_embedding",)
            if config["pooling"] == "sentence"
            else ("last_hidden_state", "logits", "token_embeddings")
        )
        self._output = next(name for name in candidates if name in names)
        self._pooling, self._normalize = config["pooling"], config["normalize"]

    def extract(self, texts: Sequence[str]) -> list[list[float]]:
        import numpy as np

        encoded = self._tokenizer.encode_batch(list(texts))
        ids = np.asarray([item.ids for item in encoded], dtype=np.int64)
        mask = np.asarray([item.attention_mask for item in encoded], dtype=np.int64)
        offered = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self._inputs:
            offered["token_type_ids"] = np.asarray(
                [item.type_ids for item in encoded], dtype=np.int64
            )
        if "position_ids" in self._inputs:
            offered["position_ids"] = np.maximum(np.cumsum(mask, axis=-1) - 1, 0)
        for name, width in self._media_widths.items():
            offered[name] = np.empty((0, width), dtype=np.float32)
        inputs = {
            name: value for name, value in offered.items() if name in self._inputs
        }
        values = self._session.run([self._output], inputs)[0]
        if values.ndim == 3 and self._pooling == "cls":
            values = values[:, 0, :]
        elif values.ndim == 3 and self._pooling == "mean":
            weights = mask[:, :, None].astype(values.dtype)
            values = (values * weights).sum(axis=1) / np.maximum(weights.sum(axis=1), 1)
        if values.ndim != 2:
            raise TypeError("The model did not produce one dense vector per input")
        if self._normalize:
            norm = np.linalg.norm(values, axis=1, keepdims=True)
            values = np.divide(values, norm, out=np.zeros_like(values), where=norm > 0)
        return values.tolist()


def main() -> None:
    """Read private requests from the parent and return vectors on stdout."""
    config: ModelProcessConfig = json.loads(sys.stdin.buffer.readline())
    model: _Model | None = None
    for line in sys.stdin.buffer:
        try:
            if model is None:
                model = _Model(config)
            result = {"vectors": model.extract(json.loads(line))}
            encoded = json.dumps(result, separators=(",", ":"), allow_nan=False)
        except ImportError:
            encoded = '{"error":"Install the molecule-api local-embeddings extra to run local models."}'
        except (OSError, ValueError, RuntimeError, TypeError, StopIteration):
            encoded = '{"error":"Local inference could not load the model or produce dense vectors."}'
        sys.stdout.write(encoded + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
