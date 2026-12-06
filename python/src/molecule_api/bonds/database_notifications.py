"""Owner-scoped in-app notifications backed by the selected database."""

from collections.abc import Sequence
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.database import Database, DataStore, Row, json_object
from molecule_api.notification_center import (
    BulkNotification,
    CreateNotification,
    Notification,
    NotificationPage,
    NotificationPreferences,
    NotificationQuery,
    PreferencePatch,
)


def _wire(row: Row) -> Notification:
    stamp = row["created_at"]
    if isinstance(stamp, str):
        stamp = datetime.fromisoformat(stamp)
    record: Notification = {
        "id": str(row["id"]),
        "userId": str(row["user_id"]),
        "type": row["type"],
        "title": row["title"],
        "body": row["body"],
        "read": bool(row["read"]),
        "createdAt": stamp.replace(tzinfo=UTC)
        if stamp.tzinfo is None
        else stamp.astimezone(UTC),
    }
    if row.get("data") is not None:
        record["data"] = json_object(row["data"])
    return record


def _defaults() -> NotificationPreferences:
    return {"email": True, "push": True, "sms": False, "channels": {}}


class DatabaseNotificationCenter:
    def __init__(
        self,
        database: Database,
        *,
        table: str = "notifications",
        preferences_table: str = "notification_preferences",
    ) -> None:
        self.store = DataStore(database)
        self.table = table
        self.preferences_table = preferences_table
        self.migration: str | None = None

    @classmethod
    def for_application(cls, database: Database) -> "DatabaseNotificationCenter":
        provider = cls(database)
        provider.migration = "notifications.sql"
        return provider

    async def send(
        self, user_id: str, notification: CreateNotification
    ) -> Notification:
        row = await self.store.create(
            self.table,
            {
                "id": str(uuid4()),
                "user_id": user_id,
                "type": notification["type"],
                "title": notification["title"],
                "body": notification["body"],
                "read": False,
                "data": dict(notification["data"]) if "data" in notification else None,
                "channels": list(notification["channels"])
                if "channels" in notification
                else None,
                "created_at": datetime.now(UTC),
            },
        )
        return _wire(row)

    async def send_bulk(
        self, notifications: Sequence[BulkNotification]
    ) -> list[Notification]:
        async with self.store.transaction():
            return [
                await self.send(entry["userId"], entry["notification"])
                for entry in notifications
            ]

    async def get_all(
        self, user_id: str, options: NotificationQuery | None = None
    ) -> NotificationPage:
        options = options or {}
        where: dict[str, object] = {"user_id": user_id}
        if "read" in options:
            where["read"] = options["read"]
        if options.get("type"):
            where["type"] = options["type"]
        limit = options.get("limit", 50)
        offset = options.get("offset", 0)
        rows = await self.store.find_many(
            self.table,
            order_by=(("created_at", True), ("id", True)),
            limit=limit,
            offset=offset,
            **where,
        )
        return {
            "items": [_wire(row) for row in rows],
            "total": await self.store.count(self.table, **where),
            "limit": limit,
            "offset": offset,
        }

    async def get_unread_count(self, user_id: str) -> int:
        return await self.store.count(self.table, user_id=user_id, read=False)

    async def mark_read(self, user_id: str, notification_id: str) -> bool:
        return (
            await self.store.update(
                self.table, {"read": True}, user_id=user_id, id=notification_id
            )
        ) is not None

    async def mark_all_read(self, user_id: str) -> None:
        await self.store.update(self.table, {"read": True}, user_id=user_id, read=False)

    async def delete(self, user_id: str, notification_id: str) -> bool:
        return bool(
            await self.store.delete(self.table, user_id=user_id, id=notification_id)
        )

    async def get_preferences(self, user_id: str) -> NotificationPreferences:
        row = await self.store.find_one(self.preferences_table, user_id=user_id)
        if row is None:
            return _defaults()
        return {
            "email": bool(row["email"]),
            "push": bool(row["push"]),
            "sms": bool(row["sms"]),
            "channels": json_object(row.get("channels")),
        }

    async def set_preferences(self, user_id: str, preferences: PreferencePatch) -> None:
        fields = {
            key: value
            for key, value in preferences.items()
            if key in {"email", "push", "sms", "channels"}
        }
        async with self.store.transaction():
            await self.store.lock_key(f"{self.preferences_table}:{user_id}")
            if (
                await self.store.update(self.preferences_table, fields, user_id=user_id)
                is None
            ):
                await self.store.create(
                    self.preferences_table,
                    {"id": str(uuid4()), "user_id": user_id, **_defaults(), **fields},
                )
