"""Pillow encoding and decoding for the layered image compositor."""

from asyncio import to_thread
from io import BytesIO

from PIL import Image

from molecule_api.image_compositor import CompositeFormat, RawImage


class PillowRasterCodec:
    async def decode(self, buffer: bytes) -> RawImage:
        def decode() -> RawImage:
            with Image.open(BytesIO(buffer)) as image:
                return RawImage(
                    image.convert("RGBA").tobytes(), image.width, image.height
                )

        return await to_thread(decode)

    async def encode(
        self, raw: RawImage, format: CompositeFormat, quality: int | None = None
    ) -> bytes:
        def encode() -> bytes:
            image = Image.frombytes("RGBA", (raw.width, raw.height), raw.data)
            output = BytesIO()
            options = {}
            if quality is not None and format in ("jpeg", "webp"):
                if not 1 <= quality <= 100:
                    raise ValueError("Output quality must be from 1 to 100.")
                options["quality"] = quality
            if format == "jpeg":
                image = image.convert("RGB")
            image.save(output, format.upper(), **options)
            return output.getvalue()

        return await to_thread(encode)

    async def resize_raw(self, raw: RawImage, width: int, height: int) -> RawImage:
        def resize() -> RawImage:
            image = Image.frombytes("RGBA", (raw.width, raw.height), raw.data)
            resized = image.resize((width, height), Image.Resampling.NEAREST)
            return RawImage(resized.tobytes(), width, height)

        return await to_thread(resize)
