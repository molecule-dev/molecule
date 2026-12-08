"""Bounded streaming replication to named upload providers."""

import asyncio
import json
import logging
import os
import re
from base64 import b64decode, urlsafe_b64encode
from binascii import Error as Base64Error
from collections.abc import AsyncIterable, AsyncIterator, Callable, Sequence
from contextlib import suppress
from dataclasses import dataclass, replace
from typing import Literal, TypedDict

from molecule_api.bonds.filesystem_uploads import FilesystemUploads
from molecule_api.uploads import (
    FileInfo,
    ReadableUploadProvider,
    UploadAbortedError,
    UploadedFile,
    UploadErrorHandler,
    UploadProvider,
    blocked_type_refusal,
)

MIRROR_ID_PREFIX = "mir1."
MIRROR_TARGET_NAME_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,32}\Z")
_BASE64_URL = re.compile(r"[A-Za-z0-9_-]+\Z")
_LOGGER = logging.getLogger(__name__)
type MirrorOperation = Literal["upload", "get", "delete", "abort"]


@dataclass(frozen=True)
class MirrorTarget:
    name: str
    provider: UploadProvider
    required: bool = True


@dataclass(frozen=True)
class MirrorTargetFailure:
    target: str
    operation: MirrorOperation
    error: Exception


class MirrorCopy(TypedDict):
    target: str
    id: str


class MirrorCopyLocation(MirrorCopy):
    present: bool | Literal["unknown"]


def encode_mirror_id(copies: Sequence[MirrorCopy]) -> str:
    raw = json.dumps(
        [[copy["target"], copy["id"]] for copy in copies],
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8", "backslashreplace")
    return MIRROR_ID_PREFIX + urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_mirror_id(file_id: str) -> list[MirrorCopy] | None:
    if not isinstance(file_id, str) or not file_id.startswith(MIRROR_ID_PREFIX):
        return None
    body = file_id[len(MIRROR_ID_PREFIX) :]
    if not _BASE64_URL.fullmatch(body):
        return None
    try:
        rows = json.loads(
            b64decode(body + "=" * (-len(body) % 4), altchars=b"-_", validate=True)
        )
    except (Base64Error, ValueError, RecursionError):
        return None
    if not isinstance(rows, list) or not rows:
        return None
    copies: list[MirrorCopy] = []
    names: set[str] = set()
    for entry in rows:
        if not isinstance(entry, list) or len(entry) != 2:
            return None
        target, object_id = entry
        if (
            not isinstance(target, str)
            or not MIRROR_TARGET_NAME_PATTERN.fullmatch(target)
            or target in names
            or not isinstance(object_id, str)
            or not object_id
        ):
            return None
        copies.append({"target": target, "id": object_id})
        names.add(target)
    return copies


@dataclass(frozen=True)
class _Branch:
    target: MirrorTarget
    queue: asyncio.Queue[bytes | None]
    file: UploadedFile | None
    settled: asyncio.Task[Exception | None]


async def _chunks(queue: asyncio.Queue[bytes | None]) -> AsyncIterator[bytes]:
    while (data := await queue.get()) is not None:
        yield data


async def _result(
    file: UploadedFile | None, start_error: Exception | None
) -> Exception | None:
    if start_error is not None:
        return start_error
    assert file is not None
    try:
        await file.wait()
    except Exception as error:  # noqa: BLE001 - the target's failure is handled by the mirror policy.
        return error
    if not file.uploaded or not file.id:
        return RuntimeError("The mirror target did not complete the upload.")
    return None


async def _send(branch: _Branch, chunk: bytes | None) -> None:
    if branch.settled.done():
        return
    sending = asyncio.create_task(branch.queue.put(chunk))
    try:
        await asyncio.wait(
            {sending, branch.settled}, return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        if not sending.done():
            sending.cancel()
            with suppress(asyncio.CancelledError):
                await sending


class MirrorUploads:
    def __init__(
        self,
        targets: Sequence[MirrorTarget],
        *,
        on_target_failure: Callable[[MirrorTargetFailure], None] | None = None,
    ) -> None:
        self._targets = tuple(targets)
        if not self._targets:
            raise ValueError("Mirror uploads require at least one target.")
        self._by_name: dict[str, MirrorTarget] = {}
        self._on_failure = on_target_failure
        self._pending: dict[int, tuple[str, asyncio.Task[None]]] = {}
        for target in self._targets:
            if (
                not MIRROR_TARGET_NAME_PATTERN.fullmatch(target.name)
                or target.name in self._by_name
            ):
                raise ValueError(
                    "Mirror target names must be unique and match [A-Za-z0-9_-]{1,32}."
                )
            if not isinstance(target.provider, UploadProvider):
                raise TypeError("Every mirror target must implement UploadProvider.")
            self._by_name[target.name] = target

    @classmethod
    def from_environment(cls) -> "MirrorUploads":
        primary = FilesystemUploads.from_environment()
        replica = FilesystemUploads(
            os.getenv("UPLOAD_MIRROR_REPLICA_PATH") or "uploads-replica"
        )
        if primary.directory == replica.directory:
            raise ValueError("Mirror upload directories must differ.")
        return cls([MirrorTarget("primary", primary), MirrorTarget("replica", replica)])

    @property
    def targets(self) -> tuple[dict[str, str | bool], ...]:
        return tuple(
            {"name": target.name, "required": target.required}
            for target in self._targets
        )

    def _copies(self, file_id: str, *, reorder: bool = True) -> list[MirrorCopy]:
        copies = decode_mirror_id(file_id)
        if copies is None:
            return [{"target": target.name, "id": file_id} for target in self._targets]
        if reorder:
            order = {target.name: index for index, target in enumerate(self._targets)}
            copies.sort(key=lambda copy: order.get(copy["target"], len(order)))
        return copies

    def _failure(self, name: str, operation: MirrorOperation, error: Exception) -> None:
        if self._on_failure is not None:
            try:
                self._on_failure(MirrorTargetFailure(name, operation, error))
            except Exception as callback_error:  # noqa: BLE001 - a diagnostic callback cannot change upload results.
                _LOGGER.warning(
                    "Mirror upload failure callback raised (%s)",
                    type(callback_error).__name__,
                )

    @staticmethod
    def _start(target: MirrorTarget, fieldname: str, info: FileInfo) -> _Branch:
        queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=2)
        try:
            file = target.provider.upload(fieldname, _chunks(queue), info)
        except Exception as error:  # noqa: BLE001 - target startup errors go to the caller through the upload handle.
            return _Branch(
                target, queue, None, asyncio.create_task(_result(None, error))
            )
        return _Branch(target, queue, file, asyncio.create_task(_result(file, None)))

    async def _pump(
        self,
        file: UploadedFile,
        source: AsyncIterable[bytes],
        branches: Sequence[_Branch],
    ) -> None:
        async for chunk in source:
            file.size += len(chunk)
            await asyncio.gather(*(_send(branch, chunk) for branch in branches))
        await asyncio.gather(*(_send(branch, None) for branch in branches))

    async def _rollback(self, branches: Sequence[_Branch]) -> None:
        async def rollback(branch: _Branch) -> None:
            if branch.file is None:
                return
            try:
                await branch.target.provider.abort_upload(branch.file)
                if branch.file.uploaded:
                    await branch.target.provider.delete_file(branch.file.id)
            except Exception as error:  # noqa: BLE001 - continue cleaning up the other copies.
                self._failure(branch.target.name, "abort", error)

        await asyncio.gather(*(rollback(branch) for branch in branches))
        for branch in branches:
            if not branch.settled.done():
                branch.settled.cancel()
        await asyncio.gather(
            *(branch.settled for branch in branches), return_exceptions=True
        )

    async def _replicate(
        self,
        file: UploadedFile,
        source: AsyncIterable[bytes],
        branches: Sequence[_Branch],
    ) -> None:
        completion = file.completion
        assert completion is not None
        pump = asyncio.create_task(self._pump(file, source, branches))
        by_task = {branch.settled: branch for branch in branches}
        pending = {*by_task, pump}
        successful: set[str] = set()
        failures: dict[str, Exception] = {}
        try:
            while pending:
                done, pending = await asyncio.wait(
                    pending, return_when=asyncio.FIRST_COMPLETED
                )
                if pump in done:
                    pump.result()
                for task in done - {pump}:
                    branch = by_task[task]
                    if (error := branch.settled.result()) is None:
                        successful.add(branch.target.name)
                    else:
                        failures[branch.target.name] = error
                        self._failure(branch.target.name, "upload", error)
                        if branch.target.required:
                            raise error
            stored = [
                (branch.target, branch.file)
                for branch in branches
                if branch.file is not None and branch.target.name in successful
            ]
            if not stored:
                raise next(
                    (
                        failures[branch.target.name]
                        for branch in branches
                        if branch.target.name in failures
                    ),
                    RuntimeError("No upload mirror target stored the file."),
                )
            copies: list[MirrorCopy] = [
                {"target": target.name, "id": stored_file.id}
                for target, stored_file in stored
            ]
            file.id = encode_mirror_id(copies)
            file.size = max(file.size, *(stored_file.size for _, stored_file in stored))
            file.uploaded = True
            completion.set_result(None)
        except (Exception, asyncio.CancelledError) as error:  # noqa: BLE001 - restore every copy before releasing the handle.
            if not pump.done():
                pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)
            await self._rollback(branches)
            completion.set_exception(
                UploadAbortedError()
                if isinstance(error, asyncio.CancelledError)
                else error
            )

    def upload(
        self,
        fieldname: str,
        stream: AsyncIterable[bytes],
        info: FileInfo,
        on_error: UploadErrorHandler | None = None,
    ) -> UploadedFile:
        if refusal := blocked_type_refusal(info):
            if on_error is None:
                raise refusal
            on_error(refusal)
            return UploadedFile(
                "", fieldname, info.filename or "", info.encoding, info.mime_type
            )
        loop = asyncio.get_running_loop()
        file = UploadedFile(
            "",
            fieldname,
            info.filename or "",
            info.encoding,
            info.mime_type,
            completion=loop.create_future(),
        )
        if on_error is not None:
            file.report_failure_to(on_error)

        branches = [self._start(target, fieldname, info) for target in self._targets]
        file.id = encode_mirror_id(
            [
                {
                    "target": branch.target.name,
                    "id": branch.file.id if branch.file else "",
                }
                for branch in branches
            ]
        )
        reference = id(file)
        wait_task = loop.create_task(self._replicate(file, stream, branches))
        self._pending[reference] = (file.id, wait_task)
        wait_task.add_done_callback(lambda _: self._pending.pop(reference, None))
        return file

    async def abort_upload(self, file: UploadedFile) -> None:
        active = self._pending.get(id(file))
        if active is None and file.id:
            active = next(
                (
                    pending
                    for pending in reversed(self._pending.values())
                    if pending[0] == file.id
                ),
                None,
            )
        if active is not None and not (task := active[1]).done():
            # Allow a newly scheduled worker to enter its cleanup scope first.
            await asyncio.sleep(0)
            if task.done():
                return
            if not task.cancelling():
                task.cancel()
            with suppress(asyncio.CancelledError):
                await asyncio.shield(task)
            return
        if file.id:
            await self._apply(file.id, "abort", file)

    async def _apply(
        self,
        file_id: str,
        mode: Literal["abort", "delete"],
        file: UploadedFile | None = None,
    ) -> None:
        copies = self._copies(file_id)

        async def apply(copy: MirrorCopy) -> None:
            target = self._by_name.get(copy["target"])
            if target is None:
                raise LookupError(f"Unknown upload mirror target {copy['target']!r}.")
            if mode == "delete":
                await target.provider.delete_file(copy["id"])
            elif file is not None:
                await target.provider.abort_upload(replace(file, id=copy["id"]))

        results = await asyncio.gather(
            *(apply(copy) for copy in copies), return_exceptions=True
        )
        errors = []
        for copy, result in zip(copies, results, strict=True):
            if isinstance(result, Exception):
                target = self._by_name.get(copy["target"])
                self._failure(copy["target"], mode, result)
                if target is None or target.required:
                    errors.append(result)
        if errors:
            raise errors[0]

    async def delete_file(self, id: str) -> None:
        await self._apply(id, "delete")

    async def get_file(self, id: str) -> AsyncIterator[bytes] | None:
        first: Exception | None = None
        for copy in self._copies(id):
            target = self._by_name.get(copy["target"])
            try:
                if target is None:
                    raise LookupError(
                        f"Unknown upload mirror target {copy['target']!r}."
                    )
                if not isinstance(target.provider, ReadableUploadProvider):
                    raise TypeError(
                        f"Upload mirror target {target.name!r} cannot read files."
                    )
                if (read := await target.provider.get_file(copy["id"])) is not None:
                    return read
            except Exception as error:  # noqa: BLE001 - try the next replica when a target fails.
                self._failure(copy["target"], "get", error)
                if first is None:
                    first = error
        if first is not None:
            raise first
        return None

    async def locate(self, id: str) -> list[MirrorCopyLocation]:
        async def locate(copy: MirrorCopy) -> MirrorCopyLocation:
            target = self._by_name.get(copy["target"])
            head = getattr(target.provider, "head_file", None) if target else None
            present: bool | Literal["unknown"] = "unknown"
            if callable(head):
                try:
                    present = await head(copy["id"]) is not None
                except Exception as error:  # noqa: BLE001 - a lookup failure leaves presence unknown.
                    _LOGGER.warning(
                        "Mirror object lookup failed (%s)", type(error).__name__
                    )
            return {**copy, "present": present}

        return await asyncio.gather(
            *(locate(copy) for copy in self._copies(id, reorder=False))
        )

    parse_id = staticmethod(decode_mirror_id)

    @staticmethod
    def is_mirror_id(file_id: str) -> bool:
        return decode_mirror_id(file_id) is not None
