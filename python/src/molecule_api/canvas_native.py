"""Run Molecule's pinned native PNG renderer for managed Python projects."""

import asyncio
import json
import os
import re
import shutil
from base64 import b64encode
from contextlib import suppress
from importlib.resources import as_file, files
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from molecule_api.canvas_render import CanvasDocument, RenderOptions

CANVAS_NPM_VERSION = "1.0.5"
_MANIFEST = Path("node_modules/@molecule/api-canvas-render/package.json")


def canvas_packages() -> Path | None:
    """Find an explicit renderer path or the installed runtime for this scaffold."""
    if configured := os.getenv("CANVAS_NODE_PACKAGES"):
        return Path(configured).expanduser().resolve()
    current = Path.cwd()
    for root in (current, current / "api", *current.parents):
        state = root / "molecule.python.json"
        if not state.is_file():
            continue
        try:
            runtime = json.loads(state.read_text(encoding="utf-8")).get("nodeRuntime")
        except (OSError, ValueError, AttributeError):
            return None
        if isinstance(runtime, str) and re.fullmatch(r"[0-9a-f]{16}", runtime):
            packages = root / ".molecule-python-node" / runtime
            if (packages / _MANIFEST).is_file():
                return packages
        return None
    return None


def _wire_buffer(value: object) -> dict[str, str]:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"$moleculeCanvasBuffer": b64encode(value).decode("ascii")}
    raise TypeError("Canvas inputs must be JSON values or image bytes")


async def render_managed_png(
    doc: "CanvasDocument", options: "RenderOptions", packages: Path
) -> bytes:
    """Return the native PNG without exposing process configuration to the worker."""
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("Managed canvas rendering requires Node.js")
    wire = json.dumps({"doc": doc, "options": options}, default=_wire_buffer).encode()
    worker = files("molecule_api").joinpath("canvas_worker.mjs")
    with as_file(worker) as program:
        process = await asyncio.create_subprocess_exec(
            node,
            str(program),
            str(packages),
            CANVAS_NPM_VERSION,
            env={"PATH": os.getenv("PATH", os.defpath)},
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(wire), 30)
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
    if process.returncode != 0 or not output.startswith(b"\x89PNG\r\n\x1a\n"):
        raise RuntimeError("The managed canvas renderer could not produce a PNG")
    return output
