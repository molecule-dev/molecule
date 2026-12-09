"""Read bounded sandbox imports and strip privileged archive metadata."""

import asyncio
import io
import tarfile
from collections.abc import AsyncIterable
from pathlib import PurePosixPath


def _sanitize(data: bytearray, limit: int) -> bytes:
    clean = io.BytesIO()
    total = 0
    with (
        tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as source,
        tarfile.open(fileobj=clean, mode="w") as output,
    ):
        for member in source:
            name = PurePosixPath(member.name)
            if (
                name.is_absolute()
                or not name.parts
                or ".." in name.parts
                or not (member.isfile() or member.isdir())
            ):
                raise ValueError(
                    "Sandbox archive contains an unsupported path or member"
                )
            total += member.size
            if total > limit:
                raise ValueError(
                    "Expanded sandbox archive exceeds the transfer byte limit"
                )
            safe = tarfile.TarInfo(str(name))
            safe.type = tarfile.DIRTYPE if member.isdir() else tarfile.REGTYPE
            safe.size = member.size
            safe.mode = member.mode & 0o777
            output.addfile(
                safe, source.extractfile(member) if member.isfile() else None
            )
    return clean.getvalue()


async def read_safe_import(archive: AsyncIterable[bytes], limit: int) -> bytes:
    data = bytearray()
    async for chunk in archive:
        if len(data) + len(chunk) > limit:
            raise ValueError("Sandbox archive exceeds the transfer byte limit")
        data.extend(chunk)
    return await asyncio.to_thread(_sanitize, data, limit)
