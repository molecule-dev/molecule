"""Application-scoped device registration and revocation services."""

from collections.abc import Callable
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.analytics import Analytics
from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row, json_object
from molecule_api.database_provider import Databases
from molecule_api.logger import Logs

_TABLE = "devices"

type RevocationListener = Callable[[str | None], None]


class DeviceService:
    def __init__(self, store: DataStore | None, bonds: BondRegistry) -> None:
        self._store = store
        self._databases = Databases(bonds)
        self.analytics = Analytics(bonds)
        self.logs = Logs(bonds)
        self._listeners: dict[int, RevocationListener] = {}
        self._listener_id = 0

    @property
    def store(self) -> DataStore:
        return self._store if self._store is not None else self._databases.get_store()

    @store.setter
    def store(self, store: DataStore) -> None:
        self._store = store

    async def create_or_update(self, user_id: str, device_name: str) -> str | None:
        """Return the named device ID, touching the existing session if found."""
        try:
            device_id, created = await self.register(user_id, device_name)
        except Exception as error:  # noqa: BLE001 - the public service reports a failed registration as null
            self._record_failure("register", error)
            return None
        if created:
            await self.track_registration(user_id, device_id)
        return device_id

    async def register(self, user_id: str, device_name: str) -> tuple[str, bool]:
        """Insert or update a device in a new transaction."""
        async with self.store.transaction():
            return await self.register_in_transaction(user_id, device_name)

    async def register_in_transaction(
        self, user_id: str, device_name: str
    ) -> tuple[str, bool]:
        """Register in the authentication transaction shared by the user and device."""
        await self.store.lock_key(f"molecule:devices:{user_id}:{device_name}")
        existing = await self.store.find_one(_TABLE, userId=user_id, name=device_name)
        now = datetime.now(UTC)
        if existing is not None:
            device_id = str(existing["id"])
            updated = await self.store.update(
                _TABLE, {"updatedAt": now}, id=device_id, userId=user_id
            )
            if updated is not None:
                return device_id, False
        device_id = str(uuid4())
        await self.store.create(
            _TABLE,
            {
                "id": device_id,
                "createdAt": now,
                "updatedAt": now,
                "userId": user_id,
                "name": device_name,
            },
        )
        return device_id, True

    async def track_registration(self, user_id: str, device_id: str) -> None:
        if not self.analytics.has_provider():
            return
        try:
            await self.analytics.track(
                {
                    "name": "device.registered",
                    "userId": user_id,
                    "properties": {"deviceId": device_id},
                }
            )
        except Exception as error:  # noqa: BLE001 - analytics cannot invalidate the device registration
            self.analytics.track_bond_failure("device", "registerAnalytics", error)

    async def update_last_seen(self, device_id: str) -> None:
        try:
            await self.store.update(
                _TABLE, {"updatedAt": datetime.now(UTC)}, id=device_id
            )
        except Exception as error:  # noqa: BLE001 - a heartbeat is best-effort
            self._record_failure("update last seen", error)

    async def exists(self, device_id: str) -> bool:
        """Propagate database errors separately from a revocation or a missing row."""
        return await self.store.find_one(_TABLE, id=device_id) is not None

    async def delete(self, device_id: str) -> None:
        try:
            await self.store.delete(_TABLE, id=device_id)
        except Exception as error:  # noqa: BLE001 - the public delete service reports errors through logging
            self._record_failure("delete", error)
        else:
            self.notify_revoked(device_id)

    async def revoke_owned(self, device_id: str, user_id: str) -> bool:
        """Return whether a route revoked a device owned by its verified actor."""
        removed = await self.store.delete(_TABLE, id=device_id, userId=user_id)
        if removed:
            self.notify_revoked(device_id)
        return bool(removed)

    async def delete_by_user_id(self, user_id: str) -> None:
        try:
            await self.store.delete(_TABLE, userId=user_id)
        except Exception as error:  # noqa: BLE001 - preserve the public revocation result
            self._record_failure("delete by user", error)
        else:
            self.notify_revoked(None)

    async def delete_others_by_user_id(self, user_id: str, keep_device_id: str) -> None:
        try:
            await self.store.delete_others(_TABLE, "id", keep_device_id, userId=user_id)
        except Exception as error:  # noqa: BLE001 - preserve the public revocation result
            self._record_failure("delete other devices", error)
        else:
            self.notify_revoked(None)

    def on_revoked(self, listener: RevocationListener) -> Callable[[], None]:
        self._listener_id += 1
        identifier = self._listener_id
        self._listeners[identifier] = listener

        def unsubscribe() -> None:
            self._listeners.pop(identifier, None)

        return unsubscribe

    async def get_with_push_subscription(self, user_id: str) -> list[Row]:
        try:
            devices = await self.store.find_many(
                _TABLE, userId=user_id, hasPushSubscription=True, limit=None
            )
        except Exception as error:  # noqa: BLE001 - keep subscription search best-effort
            self._record_failure("list subscriptions", error)
            return []
        for row in devices:
            if isinstance(row.get("pushSubscription"), str):
                row["pushSubscription"] = json_object(row["pushSubscription"])
            row["hasPushSubscription"] = bool(row.get("hasPushSubscription"))
        return devices

    def _record_failure(self, operation: str, error: Exception) -> None:
        self.logs.error(
            f"Device service could not {operation}", {"errorType": type(error).__name__}
        )

    def notify_revoked(self, device_id: str | None) -> None:
        """Notify subscribers after the caller has committed a device revocation."""
        for listener in tuple(self._listeners.values()):
            try:
                listener(device_id)
            except Exception as error:  # noqa: BLE001 - all subscribers should hear about a committed revocation
                self._record_failure("notify listener", error)
