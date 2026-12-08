"""FastAPI request adapter for the layered image compositor."""

import re
from collections.abc import Awaitable, Callable, Mapping
from inspect import isawaitable
from typing import cast

from fastapi import Request, Response
from fastapi.responses import JSONResponse
from pydantic import ConfigDict, TypeAdapter, ValidationError

from molecule_api.image_compositor import (
    CompositeFormat,
    CompositeOptions,
    LayeredImage,
    RasterCodec,
    composite_image,
)

_EXTENSIONS = {"png": "png", "jpeg": "jpg", "webp": "webp"}
_BODY = TypeAdapter(
    tuple[LayeredImage, CompositeOptions], config=ConfigDict(allow_inf_nan=False)
)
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
            type(byte) in {int, float} and 0 <= byte <= 255 and int(byte) == byte
            for byte in data
        ):
            return bytes(map(int, data))
    return None


def _whole_number(value: object) -> object:
    if type(value) is float and value.is_integer():
        return int(value)
    return value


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
    if any(type(raw.get(name)) not in {int, float} for name in ("width", "height")):
        raise TypeError("doc.width and doc.height must be numbers")
    options = body.get("options")
    options = dict(options) if isinstance(options, dict) else {}
    if "format" in options and options["format"] not in tuple(_EXTENSIONS):
        raise ValueError("options.format must be one of: png, jpeg, webp")
    document = dict(raw)
    for name in ("width", "height"):
        document[name] = _whole_number(document[name])
    if "quality" in options:
        options["quality"] = _whole_number(options["quality"])
    if isinstance(resize := options.get("resize"), dict):
        options["resize"] = {
            name: _whole_number(value) if name in {"width", "height"} else value
            for name, value in resize.items()
        }
    layers = []
    for candidate in document["layers"]:
        if not isinstance(candidate, dict):
            raise TypeError("doc.layers contains a malformed layer")
        layer = dict(candidate)
        if layer.get("kind") == "image":
            layer["src"] = _normalize_bytes(layer.get("src"))
        if isinstance(mask := layer.get("mask"), dict):
            layer["mask"] = {
                **mask,
                "data": _normalize_bytes(mask.get("data")),
                "width": _whole_number(mask.get("width")),
                "height": _whole_number(mask.get("height")),
            }
        layers.append(layer)
    document["layers"] = layers
    try:
        normalized_doc, normalized_options = _BODY.validate_python(
            (document, options), strict=True
        )
    except ValidationError as error:
        locations = [issue["loc"] for issue in error.errors(include_input=False)]
        if any(location[:2] == (0, "layers") for location in locations):
            raise ValueError("doc.layers contains a malformed layer") from None
        if any(location[0] == 0 for location in locations):
            raise ValueError("doc has invalid dimensions or background") from None
        raise ValueError("options has an invalid quality or resize") from None
    normalized_doc["layers"] = [
        {**original, **normalized}
        for original, normalized in zip(layers, normalized_doc["layers"], strict=True)
    ]
    return {**document, **normalized_doc}, {**options, **normalized_options}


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
        except (ValueError, TypeError) as error:
            return JSONResponse({"error": str(error)}, status_code=400)
        if validate is not None:
            try:
                validation = validate(doc, options)
                if isawaitable(validation):
                    await validation
            except Exception as error:  # noqa: BLE001 - the validator controls public rejection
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
