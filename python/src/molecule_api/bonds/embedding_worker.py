"""Isolated ONNX inference worker for local text embeddings."""

import json
import sys
from base64 import b64decode
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Literal, NotRequired, TypedDict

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
    modalities: NotRequired[Sequence[str]]
    truncate_encoded_tokens: NotRequired[bool]


class MediaProcessInput(TypedDict, total=False):
    text: str
    image: str
    audio: str


def _model_files(config: ModelProcessConfig) -> dict[str, str]:
    main_file = config["filename"]
    names = {"text": main_file}
    for mode, stem in (("image", "vision_encoder"), ("audio", "audio_encoder")):
        if mode in config.get("modalities", ()):
            names[mode] = main_file.replace("/model", f"/{stem}", 1)
    return names


def _artifact_dir(config: ModelProcessConfig) -> Path:
    assets = _model_files(config).values()
    if local_path := config["local_path"]:
        root = Path(local_path).expanduser()
        for candidate in (root / config["model"], root):
            if (candidate / "tokenizer.json").is_file() and all(
                (candidate / name).is_file() for name in assets
            ):
                return candidate
        if not config["allow_remote"]:
            raise FileNotFoundError(
                "The configured local model directory does not contain the required files"
            )
    from huggingface_hub import snapshot_download

    return Path(
        snapshot_download(
            repo_id=config["model"],
            cache_dir=config["cache_dir"],
            local_files_only=not config["allow_remote"],
            allow_patterns=[
                *assets,
                *(f"{asset}_data*" for asset in assets),
                "tokenizer.json",
                "tokenizer_config.json",
                "config.json",
                "processor_config.json",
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
        self._truncate_encoded_tokens = config.get("truncate_encoded_tokens", False)
        self._pad_id, self._pad_token = padding_id or 0, token
        self._padding_side = tokenizer_config.get("padding_side", "right")
        fallback_maximum = (
            None
            if self._truncate_encoded_tokens
            else model_config.get("max_position_embeddings")
        )
        maximum = tokenizer_config.get("model_max_length", fallback_maximum)
        self._maximum = (
            maximum if type(maximum) is int and 0 < maximum < 2_147_483_647 else None
        )
        if self._truncate_encoded_tokens:
            self._tokenizer.no_padding()
            self._tokenizer.no_truncation()
        else:
            self._tokenizer.enable_padding(
                pad_id=self._pad_id,
                pad_token=self._pad_token,
                direction=self._padding_side,
            )
            if self._maximum is not None:
                self._tokenizer.enable_truncation(
                    max_length=self._maximum,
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
        self._media = {
            mode: ort.InferenceSession(
                str(directory / name),
                sess_options=options,
                providers=["CPUExecutionProvider"],
            )
            for mode, name in _model_files(config).items()
            if mode != "text"
        }
        self._processor_config = _json_object(directory / "processor_config.json")
        self._tokenizer_config = tokenizer_config
        self._model_config = model_config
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

    def _encode_media(self, data: MediaProcessInput) -> tuple[str, dict]:
        from molecule_api.bonds.embeddinggemma_media import (
            audio_features,
            image_features,
        )

        text = data.get("text")
        if text is None:
            text = " ".join(
                marker
                for media, marker in (("image", "<|image|>"), ("audio", "<|audio|>"))
                if media in data
            )
        config = self._tokenizer_config
        media_data = dict(data)
        features: dict[str, Any] = {}
        for media, opening, closing, prep, settings in (
            ("image", "boi_token", "eoi_token", image_features, "image_processor"),
            ("audio", "boa_token", "eoa_token", audio_features, "feature_extractor"),
        ):
            marker = config[f"{media}_token"]
            encoded = media_data.get(media)
            count = text.count(marker)
            if encoded is None and count == 0:
                continue
            if media not in self._media or not isinstance(encoded, str) or count != 1:
                raise ValueError(
                    "EmbeddingGemma expected one placeholder for each provided medium"
                )
            inputs = prep(
                b64decode(encoded, validate=True),
                self._processor_config.get(settings, {}),
            )
            output_name = f"{media}_features"
            output = self._media[media].run([output_name], inputs)[0]
            text = text.replace(
                marker, config[opening] + marker * output.shape[0] + config[closing], 1
            )
            features[output_name] = output
        return text, features

    def extract(self, inputs: Sequence[str | MediaProcessInput]) -> list[list[float]]:
        import numpy as np

        features: dict[str, Any] = {}
        if len(inputs) == 1 and isinstance(inputs[0], dict):
            text, features = self._encode_media(inputs[0])
            texts = [text]
        else:
            texts = []
            for item in inputs:
                if not isinstance(item, str):
                    raise TypeError(
                        "EmbeddingGemma media must be encoded one input at a time"
                    )
                texts.append(item)
        encoded = self._tokenizer.encode_batch(list(texts))
        if self._truncate_encoded_tokens:
            # Transformers.js truncates the encoded sequence after adding special tokens.
            width = max(len(item.ids) for item in encoded)
            if self._maximum is not None:
                width = min(width, self._maximum)
            for item in encoded:
                if len(item.ids) > width:
                    item.truncate(width)
                else:
                    item.pad(
                        width,
                        pad_id=self._pad_id,
                        pad_token=self._pad_token,
                        direction=self._padding_side,
                    )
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
            values = features.get(name)
            offered[name] = (
                values if values is not None else np.empty((0, width), dtype=np.float32)
            )
            token = self._model_config.get(f"{name.removesuffix('_features')}_token_id")
            if (
                token is not None
                and int(np.count_nonzero(ids == token)) != offered[name].shape[0]
            ):
                raise ValueError("EmbeddingGemma media vector and token counts differ")
        feed = {name: value for name, value in offered.items() if name in self._inputs}
        values = self._session.run([self._output], feed)[0]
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
