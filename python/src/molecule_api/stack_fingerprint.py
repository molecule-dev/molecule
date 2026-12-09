"""Normalize JavaScript stack traces and group errors across deployments."""

import re
from collections.abc import Callable, Iterable, Sequence
from hashlib import sha1
from typing import NotRequired, TypedDict


class NormalizedFrame(TypedDict):
    function: str
    file: str


class StackFrame(NormalizedFrame):
    line: NotRequired[int]
    column: NotRequired[int]
    isEval: bool
    isNative: bool
    raw: str


class FingerprintInput(TypedDict, total=False):
    type: str
    message: str
    stack: str | None


class FingerprintOptions(TypedDict, total=False):
    topFrames: int
    pathNormalizers: Sequence[Callable[[str], str]]
    includeType: bool
    includeMessage: bool


class ErrorGroup[T: FingerprintInput](TypedDict):
    fingerprint: str
    count: int
    sampleError: T


_V8_FRAME = re.compile(r"at\s+(?:(.+?)\s+\()?(.*?)\)?$")
_MOZ_FRAME = re.compile(r"(.*?)@(.+?)$")
_LOCATION = re.compile(r"(.*?)(?::([0-9]+))?(?::([0-9]+))?$")
_ALIAS = re.compile(r"\s+\[as\s+[^\]]+\]\s*$")


def _frame(
    raw: str, function: str, location: str, *, is_eval: bool, native: bool = False
) -> StackFrame:
    location = location.strip()
    match = _LOCATION.fullmatch(location)
    path = match[1] if match else location
    frame: StackFrame = {
        "function": function,
        "file": path,
        "isEval": is_eval,
        "isNative": native or path.startswith("node:") or path == "native",
        "raw": raw,
    }
    if match and match[2]:
        frame["line"] = int(match[2])
    if match and match[3]:
        frame["column"] = int(match[3])
    return frame


def _parse_frame(raw: str) -> StackFrame:
    if raw == "at <anonymous>":
        return _frame(raw, "<anonymous>", "", is_eval=False)
    if raw.startswith("at ") and (match := _V8_FRAME.fullmatch(raw)):
        function = match[1].strip() if match[1] is not None else "<anonymous>"
        location = match[2].strip().removeprefix("(")
        is_eval = function == "eval" or bool(re.search(r"\beval at\b", location))
        if is_eval and (inner := re.search(r"eval at .+?, (.+)$", location)):
            location = inner[1]
        function = _ALIAS.sub("", function)
        if not location and ":" in function:
            location, function = function, "<anonymous>"
        if function.endswith(".<anonymous>"):
            function = "<anonymous>"
        return _frame(
            raw, function, location, is_eval=is_eval, native="(native)" in raw
        )
    if match := _MOZ_FRAME.fullmatch(raw):
        function, location = (part.strip() for part in match.groups())
        inner = re.search(r">\s*(?:eval|Function)(?:\s+|:)(.+)$", location)
        return _frame(
            raw,
            function or "<anonymous>",
            inner[1] if inner else location,
            is_eval=inner is not None,
        )
    return {
        "function": "<unknown>",
        "file": raw,
        "isEval": False,
        "isNative": False,
        "raw": raw,
    }


def parse_stack_frames(stack: str | None) -> list[StackFrame]:
    """Parse V8 and SpiderMonkey frames, keeping unknown frame lines intact."""
    lines = [line for part in (stack or "").split("\n") if (line := part.strip())]
    if lines and "@" not in lines[0] and not re.match(r"at\b", lines[0]):
        lines = lines[1:]
    return [_parse_frame(line) for line in lines]


def _normalize_path(path: str, normalizers: Sequence[Callable[[str], str]]) -> str:
    path = path.removeprefix("file://").replace("\\", "/")
    path = re.sub(r"^[a-zA-Z]:/", "/", path)
    path = re.sub(r"^/(?:private/)?var/folders/[^/]+/[^/]+/T/", "/tmp/", path)
    for marker in ("/node_modules/", "/src/", "/dist/", "/lib/", "/build/", "/app/"):
        index = path.rfind(marker)
        if index != -1:
            path = path[index + 1 :]
            break
    path = re.sub(r"\.[a-f0-9]{6,32}(\.[a-z]+)$", r"\1", path, flags=re.IGNORECASE)
    path = re.sub(r"-[a-f0-9]{6,32}(\.[a-z]+)$", r"\1", path, flags=re.IGNORECASE)
    path = path.partition("?")[0]
    path = re.sub(
        r"(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\w.+-]+/",
        r"\1/",
        path,
        flags=re.IGNORECASE | re.ASCII,
    )
    for normalize in normalizers:
        path = normalize(path)
    return path


def normalize_frame(
    frame: StackFrame, options: FingerprintOptions | None = None
) -> NormalizedFrame:
    """Remove line, column, version and runtime-specific noise from a frame."""
    if frame["isEval"]:
        return {"function": "<eval>", "file": "<eval>"}
    function = frame["function"]
    if function == "<unknown>":
        path = frame["raw"]
    else:
        function = _ALIAS.sub("", function.strip())
        function = re.sub(r"^(?:Object|Module)\.(?=\S)", "", function)
        path = frame["file"]
    return {
        "function": function or "<anonymous>",
        "file": _normalize_path(path, (options or {}).get("pathNormalizers", ())),
    }


def fingerprint_error(
    error: FingerprintInput, options: FingerprintOptions | None = None
) -> str:
    """Return the same SHA-1 group identifier as the TypeScript helper."""
    options = options or {}
    error_type = error.get("type", "")
    message = error.get("message", "")
    parts: list[str] = []
    if options.get("includeType", True) and error_type:
        parts.append(f"type:{error_type}")
    if options.get("includeMessage", False) and message:
        parts.append(f"message:{message}")
    frames = parse_stack_frames(error.get("stack"))[: options.get("topFrames", 5)]
    if not frames:
        parts.append(f"bare:{error_type}:{message}")
    for frame in frames:
        normalized = normalize_frame(frame, options)
        parts.append(f"frame:{normalized['function']}|{normalized['file']}")
    return sha1("\n".join(parts).encode("utf-8"), usedforsecurity=False).hexdigest()


def group_errors[T: FingerprintInput](
    errors: Iterable[T], options: FingerprintOptions | None = None
) -> list[ErrorGroup[T]]:
    """Rank groups by frequency and retain the first sample in each group."""
    groups: dict[str, ErrorGroup[T]] = {}
    for error in errors:
        fingerprint = fingerprint_error(error, options)
        if fingerprint in groups:
            groups[fingerprint]["count"] += 1
        else:
            groups[fingerprint] = {
                "fingerprint": fingerprint,
                "count": 1,
                "sampleError": error,
            }
    return sorted(groups.values(), key=lambda group: -group["count"])
