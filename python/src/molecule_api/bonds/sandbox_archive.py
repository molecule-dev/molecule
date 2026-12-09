"""Read bounded sandbox imports and strip privileged archive metadata."""

import asyncio
import tarfile
from collections.abc import AsyncIterable, AsyncIterator
from contextlib import asynccontextmanager
from pathlib import PurePosixPath
from tempfile import SpooledTemporaryFile
from typing import BinaryIO

_MEMORY_LIMIT = 4 * 1024 * 1024


def _sanitize(data: BinaryIO, clean: BinaryIO, limit: int) -> None:
    total = 0
    with (
        tarfile.open(fileobj=data, mode="r:*") as source,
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


@asynccontextmanager
async def safe_import_archive(
    archive: AsyncIterable[bytes], limit: int
) -> AsyncIterator[BinaryIO]:
    """Spool a validated plain tar so callers can stream it without a large byte buffer."""
    with (
        SpooledTemporaryFile(max_size=_MEMORY_LIMIT) as raw,
        SpooledTemporaryFile(max_size=_MEMORY_LIMIT) as clean,
    ):
        size = 0
        async for chunk in archive:
            size += len(chunk)
            if size > limit:
                raise ValueError("Sandbox archive exceeds the transfer byte limit")
            raw.write(chunk)
        raw.seek(0)
        worker = asyncio.create_task(asyncio.to_thread(_sanitize, raw, clean, limit))
        try:
            await asyncio.shield(worker)
        except asyncio.CancelledError:
            await asyncio.gather(worker, return_exceptions=True)
            raise
        clean.seek(0)
        yield clean


async def read_safe_import(archive: AsyncIterable[bytes], limit: int) -> bytes:
    async with safe_import_archive(archive, limit) as data:
        return data.read()
