"""Molecule's hosted image transformation bond."""

from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from collections.abc import Mapping
from typing import TypedDict, cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.image import (
    CropOptions,
    ImageFormat,
    ImageMetadata,
    OptimizeOptions,
    ResizeOptions,
    RotateOptions,
)

IMAGE_SERVICE_LIMITS = {"maxImageBytes": 8 * 1024 * 1024, "maxOps": 6}
_INVALID_INPUT = "hostedServices.error.invalidInput"
_TOO_LARGE = "hostedServices.error.inputTooLarge"
_HINTS = {
    401: 'Check MOLECULE_API_KEY for the "broker" or "broker:image" scope.',
    402: "The project has used its included image allowance.",
    413: "Images are limited to 8 MB and pipelines to 6 operations.",
    429: "Too many requests for this project. Slow down and retry.",
    503: "The service is temporarily unavailable. Retry after the Retry-After delay.",
}


class TransformResult(TypedDict):
    data: str
    mimeType: str
    width: int
    height: int
    format: str
    bytes: int


class MoleculeImageProvider:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 30_000,
    ) -> None:
        self._client = HostedMoleculeClient(
            "image",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            max_bytes=16 * 1024 * 1024,
        )

    async def transform(
        self, data: bytes, ops: list[Mapping[str, object]]
    ) -> TransformResult:
        if not data:
            raise MoleculeServiceError("The image is empty.", 400, _INVALID_INPUT)
        if len(data) > IMAGE_SERVICE_LIMITS["maxImageBytes"]:
            raise MoleculeServiceError(
                "The image is over the limit of 8 MB.", 413, _TOO_LARGE
            )
        if not isinstance(ops, list) or not ops:
            raise MoleculeServiceError(
                '"ops" must be a non-empty array of pipeline steps.',
                400,
                _INVALID_INPUT,
            )
        if len(ops) > IMAGE_SERVICE_LIMITS["maxOps"]:
            raise MoleculeServiceError(
                f"{len(ops)} ops is over the limit of 6.", 413, _TOO_LARGE
            )
        result = await self._client.post(
            "transform", {"image": b64encode(data).decode("ascii"), "ops": ops}
        )
        if not all(
            isinstance(result.get(key), str) for key in ("data", "mimeType", "format")
        ) or not all(
            type(result.get(key)) is int for key in ("width", "height", "bytes")
        ):
            raise MoleculeServiceError("The hosted image response is invalid.", 502)
        return cast(TransformResult, dict(result))

    async def _transform_bytes(self, data: bytes, op: Mapping[str, object]) -> bytes:
        result = await self.transform(data, [op])
        try:
            return b64decode(result["data"], validate=True)
        except (Base64Error, ValueError):
            raise MoleculeServiceError(
                "The hosted image response is invalid.", 502
            ) from None

    async def resize(self, data: bytes, options: ResizeOptions) -> bytes:
        return await self._transform_bytes(data, {"op": "resize", **options})

    async def crop(self, data: bytes, options: CropOptions) -> bytes:
        return await self._transform_bytes(data, {"op": "crop", **options})

    async def convert(
        self, data: bytes, format: ImageFormat, quality: int | None = None
    ) -> bytes:
        op: dict[str, object] = {"op": "convert", "format": format}
        if quality is not None:
            op["quality"] = quality
        return await self._transform_bytes(data, op)

    async def thumbnail(self, data: bytes, size: int) -> bytes:
        return await self._transform_bytes(data, {"op": "thumbnail", "size": size})

    async def optimize(
        self, data: bytes, options: OptimizeOptions | None = None
    ) -> bytes:
        return await self._transform_bytes(data, {"op": "optimize", **(options or {})})

    async def rotate(self, data: bytes, options: RotateOptions) -> bytes:
        return await self._transform_bytes(data, {"op": "rotate", **options})

    async def flip(self, data: bytes) -> bytes:
        return await self._transform_bytes(data, {"op": "flip"})

    async def flop(self, data: bytes) -> bytes:
        return await self._transform_bytes(data, {"op": "flop"})

    async def get_metadata(self, data: bytes) -> ImageMetadata:
        raise MoleculeServiceError(
            "The hosted image service does not serve metadata-only reads — every transform() "
            "response carries the final image's width, height, format and bytes.",
            400,
            _INVALID_INPUT,
        )
