"""Private journal entries, mood tracking, and portable exports."""

import json
import logging
import re
from collections.abc import Awaitable
from datetime import UTC, date, datetime, timedelta
from math import floor
from typing import Annotated, Literal, cast
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from molecule_api.bond import BondRegistry
from molecule_api.config import parse_config_json, parse_config_number
from molecule_api.database import DataStore, Row
from molecule_api.encryption import Encryption
from molecule_api.http import ApiError, json_response
from molecule_api.i18n import I18n
from molecule_api.js_values import JS_SPACE_CLASS
from molecule_api.request_validation import (
    IdParams,
    UuidString,
    validate_body,
    validate_params,
)
from molecule_api.session import Sessions, resource_id

_ENTRIES = "journal_entries"
_MOODS = "mood_entries"
_ORDER = (("written_at", True), ("id", True))
_DAY = timedelta(days=1)
logger = logging.getLogger(__name__)
type Mood = Literal["struggling", "low", "neutral", "good", "radiant"]
type ExportFormat = Literal["json", "csv", "txt"]
MOOD_LEVELS: tuple[Mood, ...] = ("struggling", "low", "neutral", "good", "radiant")
SCORE_BY_LEVEL = {name: index for index, name in enumerate(MOOD_LEVELS, start=1)}
_EXPORT_FIELDS = ("id", "date", "title", "mood", "tags", "word_count", "body")
_WHITESPACE = re.compile(rf"[{JS_SPACE_CLASS}]+")
EntryText = Annotated[str, StringConstraints(min_length=1, max_length=50_000)]
Tag = Annotated[str, StringConstraints(min_length=1, max_length=64)]


def _datetime(value: datetime | str) -> datetime:
    stamp = datetime.fromisoformat(value) if isinstance(value, str) else value
    return stamp.astimezone(UTC) if stamp.tzinfo else stamp.replace(tzinfo=UTC)


def _iso(value: datetime | str) -> str:
    return _datetime(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def level_by_score(score: float | None) -> Mood:
    return MOOD_LEVELS[
        max(1, min(5, floor((score if score is not None else 3) + 0.5))) - 1
    ]


def normalize_score(score: float | None) -> float:
    return 0.5 if score is None else max(0.0, min(1.0, (score - 1) / 4))


class EntryPatch(BaseModel):
    model_config = ConfigDict(strict=True)
    mood: Mood = "neutral"
    title: Annotated[str, StringConstraints(max_length=240)] = ""
    body: EntryText = ""
    tags: list[Tag] = Field(default_factory=list, max_length=50)
    prompt_id: UuidString = ""
    written_at: str = ""

    @field_validator("prompt_id")
    @classmethod
    def prompt(cls, value: str) -> str:
        identifier = resource_id(value)
        if identifier is None:
            raise ValueError("Prompt ID requires a UUID")
        return identifier


class EntryCreate(EntryPatch):
    body: EntryText

    @field_validator("written_at")
    @classmethod
    def date_value(cls, value: str) -> str:
        return _iso(value) if value else value


def _list(value: object) -> list:
    if isinstance(value, str):
        try:
            value = parse_config_json(value)
        except (ValueError, RecursionError):
            return []
    return value if isinstance(value, list) else []


def _preview(body: str) -> str:
    text = _WHITESPACE.sub(" ", body).strip(" ")
    encoded = text.encode("utf-16-le", errors="surrogatepass")
    return (
        text
        if len(encoded) <= 400
        else encoded[:394].decode("utf-16-le", errors="surrogatepass") + "…"
    )


def _csv_cell(value: object) -> str:
    cell = "" if value is None else str(value)
    if any(char in cell for char in ',\r\n"'):
        return '"' + cell.replace('"', '""') + '"'
    return cell


def format_export(
    records: list[Row],
    format: ExportFormat,
    *,
    at: datetime | None = None,
) -> tuple[str, str]:
    stamp = _iso(at or datetime.now(UTC))
    if format == "json":
        return (
            "application/json; charset=utf-8",
            json.dumps(
                {"exported_at": stamp, "records": records}, ensure_ascii=False, indent=2
            ),
        )
    if format == "csv":
        lines = [",".join(_EXPORT_FIELDS)]
        for record in records:
            row = {**record, "tags": "|".join(record["tags"])}
            lines.append(",".join(_csv_cell(row[field]) for field in _EXPORT_FIELDS))
        return "text/csv; charset=utf-8", "\n".join(lines)
    lines = [f"Journal export — {stamp}", ""]
    for record in records:
        lines.append(f"# {record['date']}  •  {record['mood'].upper()}")
        if record["title"]:
            lines.append(f"## {record['title']}")
        lines.extend(("", record["body"]))
        if record["tags"]:
            lines.append("Tags: " + ", ".join(record["tags"]))
        lines.extend(("", "-----", ""))
    return "text/plain; charset=utf-8", "\n".join(lines)


class JournalEntries:
    def __init__(self, store: DataStore, encryption: Encryption) -> None:
        self.store, self.encryption = store, encryption

    async def decrypt_if_needed(self, row: Row) -> str:
        """Read an encrypted journal body with the legacy plaintext fallback."""
        if row["body_encrypted"] and self.encryption.has_provider():
            try:
                return await self.encryption.decrypt(
                    row["body_encrypted"], row["user_id"]
                )
            except Exception:  # noqa: BLE001 - existing plaintext remains readable
                logger.debug("Journal body decryption failed")
        return row["body"] or ""

    async def _mood(self, entry: Row) -> Mood:
        mood = (
            await self.store.find_one(
                _MOODS, id=entry["mood_id"], user_id=entry["user_id"]
            )
            if entry["mood_id"]
            else None
        )
        return level_by_score(mood["score"]) if mood else "neutral"

    async def shape_entry(self, row: Row, body: str | None = None) -> Row:
        """Project a stored entry into its public owner-scoped response."""
        if body is None:
            body = await self.decrypt_if_needed(row)
        return {
            "id": row["id"],
            "date": _iso(row["written_at"]),
            "title": row["title"] or "",
            "preview": _preview(body),
            "body": body,
            "mood": await self._mood(row),
            "tags": _list(row["tags"]),
            "word_count": row["word_count"],
            "ai_summary": row["ai_summary"],
            "ai_themes": _list(row["ai_themes"]),
            "prompt": row["prompt_id"],
        }

    async def _for_owner(self, user_id: str, limit: int) -> list[Row]:
        return await self.store.find_many(
            _ENTRIES, user_id=user_id, order_by=_ORDER, limit=limit
        )

    async def list_entries(self, user_id: str, limit: int = 100) -> list[Row]:
        return [
            await self.shape_entry(row) for row in await self._for_owner(user_id, limit)
        ]

    async def get(self, user_id: str, entry_id: str) -> Row | None:
        identifier = resource_id(entry_id)
        row = (
            await self.store.find_one(_ENTRIES, id=identifier, user_id=user_id)
            if identifier
            else None
        )
        return await self.shape_entry(row) if row else None

    async def _body_fields(self, body: str, user_id: str) -> Row:
        ciphertext = (
            await self.encryption.encrypt(body, user_id)
            if self.encryption.has_provider()
            else None
        )
        return {
            "body": body,
            "body_encrypted": ciphertext,
            "word_count": sum(bool(word) for word in _WHITESPACE.split(body)),
        }

    async def _mood_row(
        self,
        user_id: str,
        mood: Mood,
        at: datetime,
        *,
        entry_id: str | None = None,
    ) -> Row:
        return await self.store.create(
            _MOODS,
            {
                "id": str(uuid4()),
                "user_id": user_id,
                "score": SCORE_BY_LEVEL[mood],
                "label": mood,
                "recorded_at": at,
                "created_at": at,
                "journal_entry_id": entry_id,
            },
        )

    async def _daily_mood(self, user_id: str, mood: Mood, at: datetime) -> str:
        start = at.replace(hour=0, minute=0, second=0, microsecond=0)
        await self.store.lock_key(f"journal:mood:{user_id}:{start.date().isoformat()}")
        result = await self.store.database.query(
            """SELECT id FROM mood_entries WHERE user_id = $1 AND recorded_at >= $2
               AND recorded_at < $3 ORDER BY recorded_at DESC, id DESC LIMIT 1""",
            (user_id, start, start + _DAY),
        )
        if not result.rows:
            row = await self._mood_row(user_id, mood, at)
            return row["id"]
        mood_id = result.rows[0]["id"]
        await self.store.update(
            _MOODS,
            {"score": SCORE_BY_LEVEL[mood], "label": mood},
            id=mood_id,
            user_id=user_id,
        )
        return mood_id

    async def create(self, user_id: str, data: EntryCreate) -> Row:
        now = datetime.now(UTC)
        body_fields = await self._body_fields(data.body, user_id)
        async with self.store.transaction():
            mood_id = (
                await self._daily_mood(user_id, data.mood, now)
                if "mood" in data.model_fields_set
                else None
            )
            row = await self.store.create(
                _ENTRIES,
                {
                    "id": str(uuid4()),
                    "user_id": user_id,
                    "title": data.title if "title" in data.model_fields_set else None,
                    "mood_id": mood_id,
                    "tags": data.tags,
                    "prompt_id": data.prompt_id or None,
                    "written_at": _datetime(data.written_at)
                    if data.written_at
                    else now,
                    **body_fields,
                },
            )
            if mood_id:
                await self.store.update(
                    _MOODS,
                    {"journal_entry_id": row["id"]},
                    id=mood_id,
                    user_id=user_id,
                )
        return await self.shape_entry(row)

    async def update(self, user_id: str, entry_id: str, data: EntryPatch) -> Row | None:
        identifier = resource_id(entry_id)
        if identifier is None:
            return None
        now = datetime.now(UTC)
        patch = data.model_dump(include={"title", "tags"}, exclude_unset=True)
        patch["updated_at"] = now
        async with self.store.transaction():
            existing = await self.store.find_one_for_update(
                _ENTRIES, id=identifier, user_id=user_id
            )
            if existing is None:
                return None
            if "body" in data.model_fields_set:
                patch.update(await self._body_fields(data.body, user_id))
            if "mood" in data.model_fields_set:
                mood_id = existing["mood_id"]
                mood = (
                    await self.store.update(
                        _MOODS,
                        {"score": SCORE_BY_LEVEL[data.mood], "label": data.mood},
                        id=mood_id,
                        user_id=user_id,
                    )
                    if mood_id
                    else None
                )
                if mood is None:
                    mood = await self._mood_row(
                        user_id, data.mood, now, entry_id=identifier
                    )
                    patch["mood_id"] = mood["id"]
            updated = await self.store.update(
                _ENTRIES, patch, id=identifier, user_id=user_id
            )
        return await self.shape_entry(updated) if updated else None

    async def delete(self, user_id: str, entry_id: str) -> bool:
        identifier = resource_id(entry_id)
        return bool(
            identifier
            and await self.store.delete(_ENTRIES, id=identifier, user_id=user_id)
        )

    async def streak(self, user_id: str, *, at: datetime | None = None) -> int:
        start = _datetime(at or datetime.now(UTC)).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        result = await self.store.database.query(
            """SELECT written_at FROM journal_entries WHERE user_id = $1
               AND written_at >= $2 AND written_at < $3""",
            (user_id, start - 364 * _DAY, start + _DAY),
        )
        days: set[date] = {_datetime(row["written_at"]).date() for row in result.rows}
        count = 0
        for offset in range(365):
            if (start - offset * _DAY).date() in days:
                count += 1
            elif offset > 0:
                break
        return count

    async def export(self, user_id: str, maximum: int = 10_000) -> list[Row]:
        records = []
        for row in await self._for_owner(user_id, maximum):
            shaped = await self.shape_entry(row)
            records.append({name: shaped[name] for name in _EXPORT_FIELDS})
        return records


class JournalError(ApiError):
    def response(self) -> Response:
        return json_response({"error": str(self)}, self.status)


_validate_create = validate_body(EntryCreate)
_validate_update = validate_body(EntryPatch)
_validate_id = validate_params(IdParams)


class JournalRoutes:
    def __init__(
        self,
        service: JournalEntries,
        sessions: Sessions,
        bonds: BondRegistry | None = None,
    ) -> None:
        self.service, self.sessions = service, sessions
        self.locale = I18n(bonds if bonds is not None else BondRegistry())

    def router(self, *, prefix: str = "/journal") -> APIRouter:
        router = APIRouter(prefix=prefix)
        router.add_api_route("/entries", self.list, methods=["GET"])
        router.add_api_route("/entries", self.create, methods=["POST"])
        router.add_api_route("/entries/{id}", self.read, methods=["GET"])
        router.add_api_route("/entries/{id}", self.update, methods=["PUT"])
        router.add_api_route("/entries/{id}", self.delete, methods=["DELETE"])
        router.add_api_route("/streak", self.streak, methods=["GET"])
        router.add_api_route("/export/{format}", self.export, methods=["GET"])
        return router

    def _error(self, status: int, key: str, message: str) -> JournalError:
        return JournalError(status, key, self.locale.translate(key, default=message))

    def _not_found(self) -> JournalError:
        return self._error(404, "journal.notFound", "Journal entry not found")

    async def _user(self, request: Request) -> str:
        try:
            return (await self.sessions.authenticate(request)).user_id
        except ApiError as error:
            if error.status != 401:
                raise
            raise self._error(401, "auth.unauthorized", "Unauthorized") from None

    async def _invoke[T](self, operation: Awaitable[T]) -> T:
        try:
            return await operation
        except Exception as error:
            raise self._error(
                500, "errors.internalServer", "Internal server error"
            ) from error

    async def list(self, request: Request) -> Response:
        user = await self._user(request)
        limit = (
            parse_config_number(",".join(request.query_params.getlist("limit"))) or 100
        )
        entries = await self._invoke(
            self.service.list_entries(user, int(max(1, min(200, limit))))
        )
        return json_response(entries)

    async def read(self, request: Request, id: str) -> Response:
        await _validate_id(request)
        user = await self._user(request)
        row = await self._invoke(self.service.get(user, id))
        if row is None:
            raise self._not_found()
        return json_response(row)

    async def create(self, request: Request) -> Response:
        entry = cast(EntryCreate, (await _validate_create(request)).body)
        user = await self._user(request)
        return json_response(await self._invoke(self.service.create(user, entry)), 201)

    async def update(self, request: Request, id: str) -> Response:
        await _validate_id(request)
        entry = cast(EntryPatch, (await _validate_update(request)).body)
        user = await self._user(request)
        updated = await self._invoke(self.service.update(user, id, entry))
        if updated is None:
            raise self._not_found()
        return json_response(updated)

    async def delete(self, request: Request, id: str) -> Response:
        await _validate_id(request)
        user = await self._user(request)
        if not await self._invoke(self.service.delete(user, id)):
            raise self._not_found()
        return Response(status_code=204)

    async def streak(self, request: Request) -> Response:
        user = await self._user(request)
        return json_response({"streak": await self._invoke(self.service.streak(user))})

    async def export(self, request: Request, format: str) -> Response:
        user = await self._user(request)
        selected = format.lower()
        if selected not in ("json", "csv", "txt"):
            raise self._error(
                400, "journal.invalidExportFormat", "Unsupported export format."
            )
        now = datetime.now(UTC)
        content_type, content = format_export(
            await self._invoke(self.service.export(user)),
            cast(ExportFormat, selected),
            at=now,
        )
        return Response(
            content=content,
            headers={
                "Content-Type": content_type,
                "Cache-Control": "no-store",
                "Content-Disposition": f'attachment; filename="journal-{now.date()}.{selected}"',
            },
        )
