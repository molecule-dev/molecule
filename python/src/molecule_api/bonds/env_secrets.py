"""Layered environment secrets with private, atomic file updates."""

import asyncio
import os
import re
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from threading import Lock

_FILE_LOCK = Lock()
_VARIABLE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_ESCAPED = re.compile(r'\\([nrt"\\])')
_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", '"': '"', "\\": "\\"}


def _parse(content: str) -> dict[str, str]:
    values = {}
    for line in content.split("\n"):
        trimmed = line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        key, separator, raw = trimmed.partition("=")
        if not separator:
            continue
        value = raw.strip()
        if len(value) >= 2 and value[0] in ('"', "'") and value[0] == value[-1]:
            value = value[1:-1]
        if raw.lstrip().startswith('"'):
            value = _ESCAPED.sub(lambda match: _ESCAPES[match[1]], value)
        values[key.strip()] = value
    return values


def _serialize(values: Mapping[str, str]) -> str:
    lines = []
    replacements = (
        ("\\", "\\\\"),
        ("\n", "\\n"),
        ("\r", "\\r"),
        ("\t", "\\t"),
        ('"', '\\"'),
    )
    for key, value in values.items():
        if re.search(r"""[\s"'#\\]""", value):
            for character, replacement in replacements:
                value = value.replace(character, replacement)
            value = f'"{value}"'
        lines.append(f"{key}={value}")
    return "\n".join(lines) + "\n"


def _read(path: Path) -> dict[str, str]:
    try:
        return _parse(path.read_bytes().decode("utf-8"))
    except FileNotFoundError:
        return {}


class EnvSecrets:
    """Resolve environment variables and optionally read or update dotenv layers."""

    name = "env"

    def __init__(
        self,
        path: str | os.PathLike[str] = ".env",
        *,
        layers: Sequence[str | os.PathLike[str]] | None = None,
        override: bool = False,
    ) -> None:
        self._layers = tuple(
            Path(layer) for layer in ((path,) if layers is None else layers)
        )
        self._override = override
        self._cache: dict[str, str] | None = None

    def _loaded(self) -> dict[str, str]:
        with _FILE_LOCK:
            if self._cache is None:
                values: dict[str, str] = {}
                for layer in self._layers:
                    values.update(_read(layer))
                self._cache = values
            return self._cache

    def _value(self, key: str, values: Mapping[str, str]) -> str | None:
        if not self._override and key in os.environ:
            return os.getenv(key)
        return values[key] if key in values else os.getenv(key)

    async def get(self, key: str) -> str | None:
        if not self._override and key in os.environ:
            return os.getenv(key)
        return self._value(key, await asyncio.to_thread(self._loaded))

    async def get_many(self, keys: Sequence[str]) -> dict[str, str | None]:
        values = await asyncio.to_thread(self._loaded)
        return {key: self._value(key, values) for key in keys}

    async def is_available(self) -> bool:
        return True

    async def sync_to_env(self, keys: Sequence[str]) -> None:
        values = await asyncio.to_thread(self._loaded)
        for key in keys:
            if key in values and (self._override or key not in os.environ):
                os.environ[key] = values[key]

    async def set(self, key: str, value: str) -> None:
        await asyncio.to_thread(self._update, key, value)

    async def delete(self, key: str) -> None:
        await asyncio.to_thread(self._update, key, None)

    def _update(self, key: str, value: str | None) -> None:
        if _VARIABLE.fullmatch(key) is None:
            raise ValueError("Invalid environment variable name.")
        if value is not None and "\0" in value:
            raise ValueError("Environment variables cannot contain NUL.")
        if not self._layers:
            raise ValueError("A writable dotenv layer is required.")

        with _FILE_LOCK:
            target = self._layers[-1]
            if target.is_symlink() or target.exists():
                target = target.resolve(strict=True)
                if not os.access(target, os.W_OK):
                    raise PermissionError("The dotenv layer is not writable.")
            if value is not None:
                # Check that the value is encodable before persisting to disk or environ.
                os.fsencode(value)
            current = _read(target)
            if value is None:
                current.pop(key, None)
            else:
                current[key] = value
            temporary = None
            try:
                with tempfile.NamedTemporaryFile(
                    mode="w",
                    encoding="utf-8",
                    newline="\n",
                    dir=target.parent,
                    prefix=f".{target.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as file:
                    temporary = Path(file.name)
                    file.write(_serialize(current))
                    file.flush()
                    os.fsync(file.fileno())
                os.replace(temporary, target)
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
            self._cache = None
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
