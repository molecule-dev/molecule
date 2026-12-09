"""Transactional local Paracrine mailboxes compatible with the Node SQLite store."""

import asyncio
import json
import math
import os
import re
import sqlite3
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import RLock
from time import monotonic, sleep, time_ns
from typing import NotRequired, TypedDict, cast
from uuid import uuid4

from molecule_api.paracrine import (
    PARACRINE_BROADCAST,
    ParacrineMessage,
    ParacrinePurgeOptions,
    ParacrineQuery,
    ParacrineRead,
    ParacrineSendInput,
    is_paracrine_agent_id,
)

_MESSAGE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,127}")
_EPOCH = "1970-01-01T00:00:00.000Z"
_EPOCH_DATETIME = datetime(1970, 1, 1, tzinfo=UTC)
_MINIMUM_TIMESTAMP = -9_223_372_036_854_775_808
_SQLITE_SCHEMA = """
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    subject TEXT,
    body TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    sent_ms INTEGER NOT NULL,
    thread_id TEXT
);
CREATE INDEX IF NOT EXISTS messages_recipient_sent ON messages(recipient, sent_ms, id);
CREATE TABLE IF NOT EXISTS recipients (
    id TEXT PRIMARY KEY,
    registered_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    recipient TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending', 'claimed', 'acknowledged')),
    claim_token TEXT,
    claimed_at INTEGER,
    sent_ms INTEGER NOT NULL DEFAULT 0,
    selection_group INTEGER NOT NULL DEFAULT 0,
    emission_count INTEGER NOT NULL DEFAULT 0,
    last_emitted_at INTEGER,
    PRIMARY KEY(message_id, recipient)
);
CREATE TABLE IF NOT EXISTS migration (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS legacy_unreadable (path TEXT PRIMARY KEY, original_path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipts (
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('read', 'delivery')),
    recipient TEXT NOT NULL,
    at TEXT NOT NULL,
    legacy INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(message_id, kind, recipient)
);
CREATE INDEX IF NOT EXISTS deliveries_pending_selection
    ON deliveries(recipient, selection_group, sent_ms, message_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS deliveries_stale_selection
    ON deliveries(recipient, selection_group, sent_ms, message_id, claimed_at) WHERE state = 'claimed';
PRAGMA user_version = 1;
COMMIT;
"""


class ParacrineFileClaimReference(TypedDict):
    messageId: str
    recipientId: str
    claimToken: str


class ParacrineFileClaim(ParacrineFileClaimReference):
    message: ParacrineMessage


class ParacrineFileClaimOptions(TypedDict):
    since: NotRequired[str]
    limit: NotRequired[float]
    leaseMs: NotRequired[float]


class ParacrineFileClaimedPending(TypedDict):
    claims: list[ParacrineFileClaim]
    hidden: int


class ParacrineFileStatus(TypedDict):
    unreadableLegacyFiles: list[str]


def _now() -> int:
    return time_ns() // 1_000_000


def _iso(milliseconds: int) -> str:
    return (
        (_EPOCH_DATETIME + timedelta(milliseconds=milliseconds))
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _parse_instant(instant: str) -> int:
    try:
        date = datetime.fromisoformat(instant)
        if date.tzinfo is None:
            date = date.replace(tzinfo=UTC) if len(instant) == 10 else date.astimezone()
        elapsed = date.astimezone(UTC) - _EPOCH_DATETIME
        return (
            elapsed.days * 86_400 + elapsed.seconds
        ) * 1000 + elapsed.microseconds // 1000
    except (ValueError, TypeError, OverflowError, OSError):
        raise ValueError(
            "Invalid paracrine instant. Use an ISO 8601 timestamp."
        ) from None


def _validate_agent(value: str, role: str) -> None:
    if not is_paracrine_agent_id(value):
        raise ValueError(f"Invalid paracrine {role} id")


def _validate_message(value: str) -> None:
    if not isinstance(value, str) or not _MESSAGE_ID.fullmatch(value):
        raise ValueError("Invalid paracrine message id")


def _base36(number: int) -> str:
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    result = ""
    while number > 0:
        number, remainder = divmod(number, len(digits))
        result = digits[remainder] + result
    return result or "0"


def _message(row: sqlite3.Row) -> ParacrineMessage:
    result: ParacrineMessage = {
        "id": row["id"],
        "from": row["sender"],
        "to": row["recipient"],
        "body": row["body"],
        "sentAt": row["sent_at"],
    }
    if row["subject"] is not None:
        result["subject"] = row["subject"]
    if row["thread_id"] is not None:
        result["threadId"] = row["thread_id"]
    return result


@contextmanager
def _transaction(db: sqlite3.Connection) -> Iterator[None]:
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


def _enable_wal(db: sqlite3.Connection) -> None:
    # SQLite can return BUSY immediately while several processes initialize the journal.
    deadline = monotonic() + 5
    while True:
        try:
            db.execute("PRAGMA journal_mode = WAL").fetchone()
            return
        except sqlite3.OperationalError as error:
            code = getattr(error, "sqlite_errorcode", 0) & 0xFF
            if (
                code not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
                or monotonic() >= deadline
            ):
                raise
            sleep(0.02)


def _entries(root: Path) -> list[Path]:
    if root.is_symlink():
        return []
    try:
        return sorted(path for path in root.iterdir() if not path.is_symlink())
    except FileNotFoundError:
        return []


def _register(db: sqlite3.Connection, recipient: str, now: int) -> None:
    if db.execute(
        "INSERT OR IGNORE INTO recipients VALUES (?, ?)", (recipient, _iso(now))
    ).rowcount:
        db.execute(
            """INSERT OR IGNORE INTO deliveries(message_id, recipient, state, sent_ms, selection_group)
            SELECT id, ?, 'pending', sent_ms, 1 FROM messages WHERE recipient = '*'""",
            (recipient,),
        )
        db.execute(
            """UPDATE deliveries SET state = 'acknowledged'
            WHERE recipient = ? AND state = 'pending' AND EXISTS (
                SELECT 1 FROM receipts r WHERE r.message_id = deliveries.message_id
                AND r.recipient = deliveries.recipient
            )""",
            (recipient,),
        )


def _insert(
    db: sqlite3.Connection, item: ParacrineMessage, sent: int, *, legacy: bool = False
) -> None:
    mode = "INSERT OR IGNORE" if legacy else "INSERT"
    inserted = db.execute(
        f"""{mode} INTO messages(id, sender, recipient, subject, body, sent_at, sent_ms, thread_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            item["id"],
            item["from"],
            item["to"],
            item.get("subject"),
            item["body"],
            item["sentAt"],
            sent,
            item.get("threadId"),
        ),
    )
    if not inserted.rowcount:
        return
    if item["to"] == PARACRINE_BROADCAST:
        db.execute(
            """INSERT INTO deliveries(message_id, recipient, state, sent_ms, selection_group)
            SELECT ?, id, 'pending', ?, 1 FROM recipients""",
            (item["id"], sent),
        )
    else:
        db.execute(
            """INSERT INTO deliveries(message_id, recipient, state, sent_ms, selection_group)
            VALUES (?, ?, 'pending', ?, 0)""",
            (item["id"], item["to"], sent),
        )
    if legacy:
        db.execute(
            """UPDATE deliveries SET state = 'acknowledged' WHERE message_id = ? AND EXISTS (
                SELECT 1 FROM receipts r WHERE r.message_id = deliveries.message_id
                AND r.recipient = deliveries.recipient
            )""",
            (item["id"],),
        )


def _ack(
    db: sqlite3.Connection,
    message_id: str,
    recipient: str,
    at: str,
    *,
    legacy: bool = False,
) -> None:
    db.execute(
        "INSERT OR IGNORE INTO receipts VALUES (?, 'read', ?, ?, ?)",
        (message_id, recipient, at, int(legacy)),
    )
    db.execute(
        """UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
        WHERE message_id = ? AND recipient = ?""",
        (message_id, recipient),
    )


class FileParacrine:
    """Open the configured mailbox when first used. SQLite coordinates processes."""

    name = "file"

    def __init__(
        self, root_dir: str | Path | None = None, *, clock_ms: Callable[[], int] = _now
    ) -> None:
        configured = root_dir if root_dir is not None else os.getenv("PARACRINE_DIR")
        self.root = (
            Path(configured)
            if configured is not None
            else Path.home() / ".agents" / "paracrine"
        )
        self._clock = clock_ms
        self._lock = RLock()
        self._db: sqlite3.Connection | None = None
        self._closed = False

    def _open(self) -> sqlite3.Connection:
        if self._closed:
            raise RuntimeError("The Paracrine store is closed")
        if self._db is not None:
            return self._db
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        database = self.root / "paracrine.sqlite"
        if self.root.is_symlink() or database.is_symlink():
            raise ValueError(
                "Paracrine storage must not use symlinks for its directory or database"
            )
        self.root.chmod(0o700)
        db = sqlite3.connect(database, isolation_level=None, check_same_thread=False)
        try:
            database.chmod(0o600)
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA busy_timeout = 5000")
            _enable_wal(db)
            db.execute("PRAGMA synchronous = FULL")
            db.execute("PRAGMA foreign_keys = ON")
            db.executescript(_SQLITE_SCHEMA)
            self._import_legacy(db)
        except BaseException:
            db.close()
            raise
        self._db = db
        return db

    async def _call[T](self, operation: Callable[[sqlite3.Connection], T]) -> T:
        def invoke() -> T:
            with self._lock:
                return operation(self._open())

        return await asyncio.to_thread(invoke)

    def close(self) -> None:
        with self._lock:
            if self._db is not None:
                self._db.close()
                self._db = None
            self._closed = True

    async def aclose(self) -> None:
        await asyncio.to_thread(self.close)

    def _read_legacy(self, db: sqlite3.Connection, path: Path) -> object:
        raw = path.read_bytes()
        try:
            return json.loads(raw)
        except (UnicodeError, ValueError):
            if self._clock() - path.stat().st_mtime_ns / 1_000_000 < 60_000:
                raise ValueError(
                    "Legacy Paracrine JSON is incomplete. Retry after it finishes writing."
                ) from None
            original = path.relative_to(self.root)
            relative = Path("legacy-unreadable") / original
            destination = self.root / relative
            for part in destination.parents:
                if part == self.root:
                    break
                if part.is_symlink():
                    raise ValueError(
                        "Paracrine quarantine must not use symlinks"
                    ) from None
            destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if destination.is_symlink():
                raise ValueError("Paracrine quarantine must not use symlinks") from None
            if destination.exists():
                if destination.read_bytes() != raw:
                    raise ValueError(
                        "Paracrine quarantine already has different contents at that path"
                    ) from None
                path.unlink()
            else:
                path.rename(destination)
            db.execute(
                "INSERT OR IGNORE INTO legacy_unreadable VALUES (?, ?)",
                (str(relative), str(original)),
            )
            return None

    def _import_legacy(self, db: sqlite3.Connection) -> None:
        with _transaction(db):
            if db.execute(
                "SELECT value FROM migration WHERE key = 'legacy-complete'"
            ).fetchone():
                return
            quarantine = self.root / "legacy-unreadable"
            directories = [quarantine]
            for directory in directories:
                for path in _entries(directory):
                    if path.is_dir():
                        directories.append(path)
                    elif path.is_file():
                        db.execute(
                            "INSERT OR IGNORE INTO legacy_unreadable VALUES (?, ?)",
                            (
                                str(path.relative_to(self.root)),
                                str(path.relative_to(quarantine)),
                            ),
                        )
            for path in _entries(self.root / "pending"):
                if path.is_dir() and is_paracrine_agent_id(path.name):
                    _register(db, path.name, self._clock())
            for mailbox in _entries(self.root / "messages"):
                if not mailbox.is_dir() or not (
                    mailbox.name == PARACRINE_BROADCAST
                    or is_paracrine_agent_id(mailbox.name)
                ):
                    continue
                for path in _entries(mailbox):
                    if path.is_file() and path.suffix == ".json":
                        self._import_message(
                            db, mailbox.name, self._read_legacy(db, path)
                        )
            for message in _entries(self.root / "reads"):
                if not message.is_dir() or not _MESSAGE_ID.fullmatch(message.name):
                    continue
                for path in _entries(message):
                    if (
                        not path.is_file()
                        or path.suffix != ".json"
                        or not is_paracrine_agent_id(path.stem)
                    ):
                        continue
                    receipt = self._read_legacy(db, path)
                    if path.exists():
                        sent = db.execute(
                            "SELECT sent_at FROM messages WHERE id = ?", (message.name,)
                        ).fetchone()
                        at = receipt.get("at") if isinstance(receipt, dict) else None
                        _ack(
                            db,
                            message.name,
                            path.stem,
                            at if isinstance(at, str) else sent[0] if sent else _EPOCH,
                            legacy=True,
                        )
            db.execute("INSERT INTO migration VALUES ('legacy-complete', 'done')")

    @staticmethod
    def _import_message(db: sqlite3.Connection, recipient: str, value: object) -> None:
        if (
            not isinstance(value, dict)
            or value.get("to") != recipient
            or not is_paracrine_agent_id(value.get("from"))
        ):
            return
        identifier, body, instant = (
            value.get("id"),
            value.get("body"),
            value.get("sentAt"),
        )
        if not (
            isinstance(identifier, str)
            and _MESSAGE_ID.fullmatch(identifier)
            and isinstance(body, str)
            and isinstance(instant, str)
            and len(instant) <= 32
            and all(
                key not in value or isinstance(value[key], str)
                for key in ("subject", "threadId")
            )
        ):
            return
        try:
            sent = _parse_instant(instant)
        except ValueError:
            return
        _insert(db, cast(ParacrineMessage, value), sent, legacy=True)

    async def send(self, message: ParacrineSendInput) -> ParacrineMessage:
        _validate_agent(message["from"], "sender")
        if message["to"] != PARACRINE_BROADCAST:
            _validate_agent(message["to"], "recipient")

        def send(db: sqlite3.Connection) -> ParacrineMessage:
            with _transaction(db):
                now = self._clock()
                sequence = db.execute(
                    "SELECT COALESCE(MAX(rowid), 0) + 1 FROM messages"
                ).fetchone()[0]
                identifier = f"{_base36(now)}-{_base36(sequence).zfill(13)}-{uuid4()}"
                item: ParacrineMessage = {
                    **message,
                    "id": identifier,
                    "sentAt": _iso(now),
                }
                _insert(db, item, now)
                return item

        return await self._call(send)

    async def receive(self, query: ParacrineQuery) -> list[ParacrineMessage]:
        recipient = query["for"]
        _validate_agent(recipient, "mailbox")
        since = (
            _parse_instant(query["since"]) if "since" in query else _MINIMUM_TIMESTAMP
        )
        prefix = query.get("subjectPrefix", "")

        def receive(db: sqlite3.Connection) -> list[ParacrineMessage]:
            with _transaction(db):
                _register(db, recipient, self._clock())
                rows = db.execute(
                    """SELECT * FROM messages WHERE recipient IN (?, '*') AND sent_ms >= ?
                    AND NOT (? AND EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = messages.id
                        AND r.kind = 'read' AND r.recipient = ?)) ORDER BY sent_ms, id""",
                    (recipient, since, query.get("unreadOnly") is True, recipient),
                )
                return [
                    _message(row)
                    for row in rows
                    if (row["subject"] or "").startswith(prefix)
                ]

        return await self._call(receive)

    async def ack(self, message_id: str, by: str) -> None:
        _validate_message(message_id)
        _validate_agent(by, "reader")

        def ack(db: sqlite3.Connection) -> None:
            with _transaction(db):
                _ack(db, message_id, by, _iso(self._clock()))

        await self._call(ack)

    async def reads(self, message_id: str) -> list[ParacrineRead]:
        _validate_message(message_id)

        def reads(db: sqlite3.Connection) -> list[ParacrineRead]:
            return [
                {
                    "messageId": message_id,
                    "by": row["recipient"]
                    + (".delivered" if row["kind"] == "delivery" else ""),
                    "at": row["at"],
                }
                for row in db.execute(
                    "SELECT kind, recipient, at FROM receipts WHERE message_id = ? ORDER BY recipient, kind",
                    (message_id,),
                )
            ]

        return await self._call(reads)

    async def purge(self, options: ParacrinePurgeOptions) -> int:
        before = _parse_instant(options["before"])

        def purge(db: sqlite3.Connection) -> int:
            with _transaction(db):
                if options.get("includeReceipts") is True:
                    db.execute(
                        "DELETE FROM receipts WHERE message_id IN (SELECT id FROM messages WHERE sent_ms < ?)",
                        (before,),
                    )
                return db.execute(
                    "DELETE FROM messages WHERE sent_ms < ?", (before,)
                ).rowcount

        return await self._call(purge)

    async def pending(self, recipient: str) -> list[str]:
        _validate_agent(recipient, "mailbox")

        def pending(db: sqlite3.Connection) -> list[str]:
            with _transaction(db):
                _register(db, recipient, self._clock())
                return [
                    row[0] + ".json"
                    for row in db.execute(
                        "SELECT message_id FROM deliveries WHERE recipient = ? AND state = 'pending' ORDER BY message_id",
                        (recipient,),
                    )
                ]

        return await self._call(pending)

    async def claim_pending(
        self, recipient: str, options: ParacrineFileClaimOptions | None = None
    ) -> ParacrineFileClaimedPending:
        _validate_agent(recipient, "mailbox")
        options = options or {}
        limit = options.get("limit", 5)
        limit = min(20, max(0, math.floor(limit) if math.isfinite(limit) else 5))
        lease = options.get("leaseMs", 30_000)
        if not math.isfinite(lease) or lease < 0:
            lease = 30_000
        since = (
            _parse_instant(options["since"])
            if "since" in options
            else _MINIMUM_TIMESTAMP
        )

        def claim(db: sqlite3.Connection) -> ParacrineFileClaimedPending:
            with _transaction(db):
                now = self._clock()
                _register(db, recipient, now)
                claims: list[ParacrineFileClaim] = []
                if not limit:
                    return {"claims": claims, "hidden": 0}
                candidates: list[sqlite3.Row] = []
                for group in (0, 1):
                    for state in ("pending", "claimed"):
                        cutoff = " AND d.claimed_at <= ?" if state == "claimed" else ""
                        times = (now - lease,) if state == "claimed" else ()
                        candidates.extend(
                            db.execute(
                                f"""SELECT m.*, d.selection_group FROM deliveries d JOIN messages m ON m.id = d.message_id
                            WHERE d.recipient = ? AND d.selection_group = ? AND d.state = '{state}'
                            AND d.sent_ms >= ?{cutoff} ORDER BY d.sent_ms, d.message_id LIMIT ?""",
                                (recipient, group, since, *times, limit + 1),
                            )
                        )
                candidates.sort(
                    key=lambda row: (row["selection_group"], row["sent_ms"], row["id"])
                )
                for row in candidates[:limit]:
                    token = str(uuid4())
                    db.execute(
                        """UPDATE deliveries SET state = 'claimed', claim_token = ?, claimed_at = ?
                        WHERE message_id = ? AND recipient = ?""",
                        (token, now, row["id"], recipient),
                    )
                    claims.append(
                        {
                            "message": _message(row),
                            "messageId": row["id"],
                            "recipientId": recipient,
                            "claimToken": token,
                        }
                    )
                return {"claims": claims, "hidden": len(candidates) - len(claims)}

        return await self._call(claim)

    async def _settle_claims(
        self, claims: Sequence[ParacrineFileClaimReference], *, acknowledge: bool
    ) -> None:
        for claim in claims:
            _validate_agent(claim["recipientId"], "mailbox")
            _validate_message(claim["messageId"])

        def settle(db: sqlite3.Connection) -> None:
            with _transaction(db):
                at = _iso(self._clock())
                for claim in claims:
                    keys = (claim["messageId"], claim["recipientId"])
                    updated = db.execute(
                        """UPDATE deliveries SET state = ?, claim_token = NULL, claimed_at = NULL
                        WHERE message_id = ? AND recipient = ? AND state = 'claimed' AND claim_token = ?""",
                        (
                            "acknowledged" if acknowledge else "pending",
                            *keys,
                            claim["claimToken"],
                        ),
                    )
                    if acknowledge and updated.rowcount:
                        db.execute(
                            "INSERT OR IGNORE INTO receipts VALUES (?, 'delivery', ?, ?, 0)",
                            (*keys, at),
                        )

        await self._call(settle)

    async def acknowledge_claims(
        self, claims: Sequence[ParacrineFileClaimReference], by: str
    ) -> None:
        _validate_agent(by, "reader")
        await self._settle_claims(claims, acknowledge=True)

    async def release_claims(
        self, claims: Sequence[ParacrineFileClaimReference]
    ) -> None:
        await self._settle_claims(claims, acknowledge=False)

    async def status(self) -> ParacrineFileStatus:
        return await self._call(
            lambda db: {
                "unreadableLegacyFiles": [
                    str(self.root / row[0])
                    for row in db.execute(
                        "SELECT path FROM legacy_unreadable ORDER BY path"
                    )
                ]
            }
        )
