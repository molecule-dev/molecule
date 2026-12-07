"""FastAPI request adapter for the layered image compositor."""

import re
from collections.abc import Awaitable, Callable, Mapping
from inspect import isawaitable
from typing import cast

from fastapi import Request, Response
from fastapi.responses import JSONResponse
from pydantic import TypeAdapter, ValidationError

from molecule_api.image_compositor import (
    CompositeFormat,
    CompositeOptions,
    LayeredImage,
    RasterCodec,
    composite_image,
)

_EXTENSIONS = {"png": "png", "jpeg": "jpg", "webp": "webp"}
_BODY = TypeAdapter(tuple[LayeredImage, CompositeOptions])
_FILENAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
type CompositeValidator = Callable[
    [LayeredImage, CompositeOptions], Awaitable[None] | None
]


def content_type_for_format(format: CompositeFormat) -> str:
    return "image/" + format


def extension_for_format(format: CompositeFormat) -> str:
    return _EXTENSIONS[format]


def _normalize_bytes(value: object) -> bytes | None:
    if isinstance(value, bytes):
        return value
    if isinstance(value, Mapping) and value.get("type") == "Buffer":
        data = value.get("data")
        if isinstance(data, list) and all(
            type(byte) is int and 0 <= byte <= 255 for byte in data
        ):
            return bytes(data)
    return None


def _request(body: object) -> tuple[LayeredImage, CompositeOptions]:
    if not isinstance(body, Mapping):
        raise TypeError("Request body must be a JSON object")
    raw = body.get("doc")
    if raw is None:
        raw = body.get("document")
    if not isinstance(raw, dict):
        raise TypeError("Request body must contain `doc` (the layered-image document)")
    if not isinstance(raw.get("layers"), list):
        raise TypeError("doc.layers must be an array")
    options = body.get("options")
    options = options if isinstance(options, dict) else {}
    if "format" in options and options["format"] not in tuple(_EXTENSIONS):
        raise ValueError("options.format must be one of: png, jpeg, webp")
    document = dict(raw)
    layers = []
    for candidate in document["layers"]:
        if not isinstance(candidate, dict):
            raise TypeError("doc.layers contains a malformed layer")
        layer = dict(candidate)
        if layer.get("kind") == "image":
            layer["src"] = _normalize_bytes(layer.get("src"))
        if isinstance(mask := layer.get("mask"), dict):
            layer["mask"] = {**mask, "data": _normalize_bytes(mask.get("data"))}
        layers.append(layer)
    document["layers"] = layers
    try:
        return _BODY.validate_python((document, options), strict=True)
    except ValidationError as error:
        if any(
            issue["loc"][:2] == (0, "layers")
            for issue in error.errors(include_input=False)
        ):
            raise ValueError("doc.layers contains a malformed layer") from None
        raise ValueError(
            "Document dimensions, background, or options are invalid"
        ) from None


def create_image_composite_handler(
    *,
    raster: RasterCodec | None = None,
    filename: str = "composite",
    validate: CompositeValidator | None = None,
) -> Callable[[Request], Awaitable[Response]]:
    if not _FILENAME.fullmatch(filename):
        raise ValueError("Invalid image download filename.")

    async def handle(request: Request) -> Response:
        try:
            doc, options = _request(await request.json())
            if validate is not None:
                validation = validate(doc, options)
                if isawaitable(validation):
                    await validation
        except (ValueError, TypeError) as error:
            return JSONResponse({"error": str(error)}, status_code=400)
        encoded = await composite_image(
            doc, options, raster=raster, bonds=getattr(request.app.state, "bonds", None)
        )
        format = cast(CompositeFormat, options.get("format", "png"))
        return Response(
            encoded,
            media_type=content_type_for_format(format),
            headers={
                "Content-Disposition": f'attachment; filename="{filename}.{extension_for_format(format)}"'
            },
        )

    return handle
