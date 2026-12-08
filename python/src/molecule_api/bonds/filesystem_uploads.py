"""Local file uploads with atomic publication and UUID-addressed reads."""

import asyncio
import errno
import logging
import os
import re
import stat
import tempfile
from collections.abc import AsyncIterable, AsyncIterator, Callable
from contextlib import suppress
from pathlib import Path
from uuid import uuid4

from molecule_api.process_lifecycle import LifecycleCheck, ProcessLifecycle
from molecule_api.uploads import (
    FileInfo,
    UploadAbortedError,
    UploadedFile,
    UploadErrorHandler,
    blocked_type_refusal,
)

_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_MISSING = {errno.ENOENT, errno.ENOTDIR, errno.ENAMETOOLONG, errno.ELOOP}
logger = logging.getLogger(__name__)


def _utf16_prefix(value: str, length: int) -> str:
    return value.encode("utf-16-le", "surrogatepass")[: length * 2].decode(
        "utf-16-le", "surrogatepass"
    )


async def _disk[T](call: Callable[[], T]) -> T:
    task = asyncio.create_task(asyncio.to_thread(call))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


class FilesystemUploads:
    """Store uploaded bytes in a configured directory under generated identifiers."""

    def __init__(self, directory: str | Path = "uploads") -> None:
        self.directory = Path(directory).resolve()
        self._pending: dict[str, asyncio.Task] = {}
        try:
            self._ensure_directory()
        except OSError as error:
            raise OSError(
                error.errno,
                "Could not create the upload directory. Set FILE_UPLOAD_PATH to a writable directory.",
            ) from None

    @classmethod
    def from_environment(cls) -> "FilesystemUploads":
        """Read the production or local storage directory from FILE_UPLOAD_PATH."""
        return cls(os.getenv("FILE_UPLOAD_PATH") or "uploads")

    def register_upload_lifecycle(self, lifecycle: ProcessLifecycle) -> None:
        lifecycle.register_readiness_check(
            LifecycleCheck(
                "storage",
                self.ping,
                timeout_ms=1000,
                critical=False,
                description="The upload directory is writable",
            )
        )

    def _ensure_directory(self) -> None:
        try:
            self.directory.mkdir(mode=0o700, parents=True)
        except FileExistsError:
            if not self.directory.is_dir():
                raise
        else:
            try:
                (self.directory / ".gitignore").write_text("*\n", encoding="utf-8")
            except OSError:
                logger.warning(
                    "Could not exclude the created upload directory from Git"
                )

    def upload(
        self,
        fieldname: str,
        stream: AsyncIterable[bytes],
        info: FileInfo,
        on_error: UploadErrorHandler | None = None,
    ) -> UploadedFile:
        """Start a file write and return its metadata and completion handle."""
        refusal = blocked_type_refusal(info)
        if refusal is not None and on_error is None:
            raise refusal
        loop = asyncio.get_running_loop()
        file = UploadedFile(
            str(uuid4()),
            fieldname,
            _utf16_prefix(info.filename or "", 1023),
            _utf16_prefix(info.encoding, 1023),
            _utf16_prefix(info.mime_type, 255),
            completion=loop.create_future() if refusal is None else None,
        )
        if on_error is not None:
            if refusal is not None:
                on_error(refusal)
                return file
            file.report_failure_to(on_error)
        task = loop.create_task(self._store(file, stream))
        self._pending[file.id] = task
        task.add_done_callback(lambda _: self._pending.pop(file.id, None))
        return file

    async def _store(self, file: UploadedFile, stream: AsyncIterable[bytes]) -> None:
        def publish() -> None:
            temporary.replace(final)

        temporary = self.directory / f".{file.id}.incomplete"
        final = self.directory / file.id
        completion = file.completion
        assert completion is not None
        try:
            fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "wb", buffering=0) as writer:
                async for chunk in stream:

                    def write_all(data=chunk) -> None:
                        buffer = memoryview(data)
                        while buffer:
                            written = writer.write(buffer)
                            if not written:
                                raise OSError("Could not write an upload chunk")
                            buffer = buffer[written:]

                    await _disk(write_all)
                    file.size += len(chunk)
            await _disk(publish)
        except asyncio.CancelledError:
            self._remove_partial(final)
            if not completion.done():
                completion.set_exception(UploadAbortedError())
        except Exception as error:  # noqa: BLE001 - propagate storage and stream errors through the upload handle
            if not completion.done():
                completion.set_exception(error)
        else:
            file.uploaded = True
            if not completion.done():
                completion.set_result(None)
        finally:
            self._remove_partial(temporary)

    @staticmethod
    def _remove_partial(path: Path) -> None:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            logger.warning("Could not remove a staged upload")

    async def abort_upload(self, file: UploadedFile) -> None:
        """Abort an in-progress write and remove any data it staged."""
        task = self._pending.get(file.id)
        if task is None or task.done():
            return
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
        if file.completion is not None and not file.completion.done():
            file.completion.set_exception(UploadAbortedError())

    async def delete_file(self, id: str) -> None:
        """Remove an existing regular file with the provider's identifier format."""
        if not _ID.fullmatch(id):
            return
        path = self.directory / id

        def remove() -> None:
            if stat.S_ISREG(path.lstat().st_mode):
                path.unlink()

        await asyncio.to_thread(remove)

    async def get_file(self, id: str) -> AsyncIterator[bytes] | None:
        """Return a regular file stream, ignoring absent and nonfile entries."""
        if not _ID.fullmatch(id):
            return None
        path = self.directory / id
        try:
            if not stat.S_ISREG((await asyncio.to_thread(path.lstat)).st_mode):
                return None
        except OSError as error:
            if error.errno in _MISSING:
                return None
            raise

        async def chunks() -> AsyncIterator[bytes]:
            try:
                descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except OSError as error:
                if error.errno in _MISSING:
                    return
                raise
            with os.fdopen(descriptor, "rb") as stream:
                if not stat.S_ISREG(os.fstat(descriptor).st_mode):
                    return
                while chunk := await _disk(lambda: stream.read(64 * 1024)):
                    yield chunk

        return chunks()

    async def get_file_stream(self, id: str) -> AsyncIterator[bytes]:
        """Open a stored upload, with a missing-file error for an absent UUID."""
        if not _ID.fullmatch(id):
            raise ValueError("Invalid file ID")
        stream = await self.get_file(id)
        if stream is None:
            raise FileNotFoundError(errno.ENOENT, "No stored file has the ID")
        return stream

    async def ping(self) -> None:
        """Verify that the upload directory allows a temporary write."""

        def verify() -> None:
            with tempfile.TemporaryFile(dir=self.directory):
                pass

        await asyncio.to_thread(verify)
