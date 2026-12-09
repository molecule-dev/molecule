"""Owner-scoped firmware releases and transactional device rollout records."""

import json
import logging
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from math import floor
from typing import Literal, Protocol, Required, TypedDict, cast, runtime_checkable
from uuid import uuid4

from molecule_api.database import DataStore, Row

FirmwareStatus = Literal["draft", "published", "deprecated"]
RolloutStrategy = Literal["immediate", "canary", "gradual"]
RolloutStatus = Literal["pending", "active", "completed", "failed", "canceled"]
RolloutTaskStatus = Literal["pending", "in_progress", "completed", "failed"]
_UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.IGNORECASE)
_FIRMWARE = "firmware_versions"
_ROLLOUTS = "firmware_rollouts"
_TASKS = "firmware_update_tasks"
_DEVICES = "iot_devices"
_STAMP_FIELDS = ("created_at", "updated_at", "released_at", "completed_at")
_LOGGER = logging.getLogger(__name__)


def is_uuid(value: str) -> bool:
    return bool(_UUID.fullmatch(value))


def _wire(row: Row) -> Row:
    result = row.copy()
    for name in _STAMP_FIELDS:
        if isinstance(value := result.get(name), str):
            instant = datetime.fromisoformat(value)
            result[name] = instant.replace(tzinfo=instant.tzinfo or UTC).astimezone(UTC)
    if isinstance(devices := row.get("device_ids"), str):
        result["device_ids"] = json.loads(devices)
    return result


def _now() -> datetime:
    return datetime.now(UTC)


def _broadcast_record(record: Row) -> Row:
    return {
        key: value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        if isinstance(value, datetime)
        else value
        for key, value in _wire(record).items()
    }


@runtime_checkable
class FirmwareDevices(Protocol):
    async def owner_id(self, device_id: str) -> str | None: ...
    async def targets(
        self, owner: str, explicit: Sequence[str], fleet_id: str | None
    ) -> list[str]: ...
    async def enqueue(
        self, device_id: str, payload: Mapping[str, object], now: datetime
    ) -> Row: ...
    async def update_version(
        self, owner: str, device: str, version: str, now: datetime
    ) -> None: ...


class DatabaseFirmwareDevices:
    """Bridge to the application's existing IoT device, fleet, and command tables."""

    def __init__(self, store: DataStore) -> None:
        self._store = store

    async def owner_id(self, device_id: str) -> str | None:
        if (row := await self._store.find_one(_DEVICES, id=device_id)) is None:
            return None
        return str(row["owner_id"])

    async def targets(
        self, owner: str, explicit: Sequence[str], fleet_id: str | None
    ) -> list[str]:
        if not explicit and not fleet_id:
            return []
        owned = {
            str(row["id"])
            for row in await self._store.find_many(
                _DEVICES, owner_id=owner, limit=10_000
            )
        }
        assignments = list(explicit)
        if fleet_id and await self._store.find_one(
            "fleets", id=fleet_id, owner_id=owner
        ):
            memberships = await self._store.find_many(
                "fleet_memberships", fleet_id=fleet_id, limit=10_000
            )
            assignments.extend(str(row["device_id"]) for row in memberships)
        return list(dict.fromkeys(device for device in assignments if device in owned))

    async def enqueue(
        self, device_id: str, payload: Mapping[str, object], now: datetime
    ) -> Row:
        return await self._store.create(
            "device_commands",
            {
                "id": str(uuid4()),
                "device_id": device_id,
                "command_type": "firmware_update",
                "payload": dict(payload),
                "priority": "high",
                "status": "pending",
                "result": None,
                "error_message": None,
                "acknowledged_at": None,
                "completed_at": None,
                "created_at": now,
                "updated_at": now,
            },
        )

    async def update_version(
        self, owner: str, device: str, version: str, now: datetime
    ) -> None:
        await self._store.update(
            _DEVICES,
            {"firmware_version": version, "updated_at": now},
            id=device,
            owner_id=owner,
        )


class FirmwareCreate(TypedDict, total=False):
    version: Required[str]
    device_type: Required[str]
    release_notes: str
    download_url: str | None
    checksum: str | None
    file_size: int


class FirmwareFilters(TypedDict, total=False):
    device_type: str
    firmware_id: str
    status: FirmwareStatus | RolloutStatus


@dataclass(frozen=True)
class FirmwareRollout:
    row: Row
    targets: tuple[str, ...]


@dataclass(frozen=True)
class FirmwareDeviceIdentity:
    device_id: str
    owner_id: str


class FirmwareRolloutError(Exception):
    def __init__(
        self, reason: Literal["not_found", "not_published", "no_targets"]
    ) -> None:
        super().__init__(reason)
        self.reason = reason


class Firmware:
    def __init__(
        self,
        store: DataStore,
        *,
        devices: FirmwareDevices | None = None,
        broadcast: Callable[[str, str, object], Awaitable[None]] | None = None,
    ) -> None:
        self._store = store
        self.devices = (
            devices if devices is not None else DatabaseFirmwareDevices(store)
        )
        self._broadcast = broadcast

    async def _list(
        self,
        table: str,
        owner: str,
        page: int,
        limit: int,
        filters: Mapping[str, object],
    ) -> list[Row]:
        query = cast(
            FirmwareFilters, {key: value for key, value in filters.items() if value}
        )
        return [
            _wire(row)
            for row in await self._store.find_many(
                table,
                owner_id=owner,
                limit=limit,
                offset=(page - 1) * limit,
                order_by="created_at",
                descending=True,
                **query,
            )
        ]

    async def list_firmware_for_owner(
        self,
        owner: str,
        *,
        device_type: str | None = None,
        status: FirmwareStatus | None = None,
        page: int = 1,
        limit: int = 50,
    ) -> list[Row]:
        return await self._list(
            _FIRMWARE,
            owner,
            page,
            limit,
            {"device_type": device_type, "status": status},
        )

    async def get_firmware_for_owner(self, owner: str, firmware_id: str) -> Row | None:
        if not is_uuid(firmware_id):
            return None
        row = await self._store.find_one(
            _FIRMWARE, owner_id=owner, id=firmware_id.lower()
        )
        return _wire(row) if row else None

    async def create_firmware_for_owner(self, owner: str, data: FirmwareCreate) -> Row:
        now = _now()
        return _wire(
            await self._store.create(
                _FIRMWARE,
                {
                    "id": str(uuid4()),
                    "owner_id": owner,
                    "version": data["version"],
                    "device_type": data["device_type"],
                    "release_notes": data.get("release_notes", ""),
                    "download_url": data.get("download_url"),
                    "checksum": data.get("checksum"),
                    "file_size": data.get("file_size", 0),
                    "status": "draft",
                    "released_at": None,
                    "created_at": now,
                    "updated_at": now,
                },
            )
        )

    async def update_firmware_for_owner(
        self, owner: str, firmware_id: str, patch: Mapping[str, object]
    ) -> Row | None:
        if not is_uuid(firmware_id):
            return None
        allowed = {"release_notes", "download_url", "checksum", "file_size", "status"}
        changes = {key: value for key, value in patch.items() if key in allowed}
        row = await self._store.update(
            _FIRMWARE,
            {**changes, "updated_at": _now()},
            id=firmware_id.lower(),
            owner_id=owner,
        )
        return _wire(row) if row else None

    async def publish_firmware_for_owner(
        self, owner: str, firmware_id: str
    ) -> Row | None:
        if not is_uuid(firmware_id):
            return None
        now = _now()
        row = await self._store.update(
            _FIRMWARE,
            {"status": "published", "released_at": now, "updated_at": now},
            id=firmware_id.lower(),
            owner_id=owner,
        )
        return _wire(row) if row else None

    async def list_rollouts_for_owner(
        self,
        owner: str,
        *,
        firmware_id: str | None = None,
        status: RolloutStatus | None = None,
        page: int = 1,
        limit: int = 50,
    ) -> list[Row]:
        if firmware_id and not is_uuid(firmware_id):
            return []
        return await self._list(
            _ROLLOUTS,
            owner,
            page,
            limit,
            {"firmware_id": firmware_id, "status": status},
        )

    async def create_rollout_for_owner(
        self,
        owner: str,
        firmware_id: str,
        *,
        device_ids: Sequence[str] = (),
        fleet_id: str | None = None,
        strategy: RolloutStrategy = "immediate",
    ) -> FirmwareRollout:
        if not is_uuid(firmware_id):
            raise FirmwareRolloutError("not_found")
        firmware_id = firmware_id.lower()
        fleet_id = fleet_id.lower() if fleet_id and is_uuid(fleet_id) else None
        selected = [device.lower() for device in device_ids if is_uuid(device)]
        queued: list[tuple[str, Row]] = []
        async with self._store.transaction():
            firmware = await self._store.find_one_for_update(
                _FIRMWARE, id=firmware_id, owner_id=owner
            )
            if firmware is None:
                raise FirmwareRolloutError("not_found")
            if firmware["status"] != "published":
                raise FirmwareRolloutError("not_published")
            targets = tuple(await self.devices.targets(owner, selected, fleet_id))
            if not targets:
                raise FirmwareRolloutError("no_targets")
            now = _now()
            rollout = await self._store.create(
                _ROLLOUTS,
                {
                    "id": str(uuid4()),
                    "owner_id": owner,
                    "firmware_id": firmware_id,
                    "fleet_id": fleet_id,
                    "device_ids": list(targets),
                    "strategy": strategy,
                    "status": "active",
                    "target_count": len(targets),
                    "completed_count": 0,
                    "failed_count": 0,
                    "progress_percent": 0,
                    "created_at": now,
                    "updated_at": now,
                },
            )
            for device in targets:
                await self._store.create(
                    _TASKS,
                    {
                        "id": str(uuid4()),
                        "rollout_id": rollout["id"],
                        "firmware_id": firmware_id,
                        "device_id": device,
                        "status": "pending",
                        "error_message": None,
                        "completed_at": None,
                        "created_at": now,
                        "updated_at": now,
                    },
                )
                command = await self.devices.enqueue(
                    device,
                    {
                        "firmware_id": firmware_id,
                        "version": firmware["version"],
                        "download_url": firmware["download_url"],
                        "checksum": firmware["checksum"],
                        "rollout_id": rollout["id"],
                    },
                    now,
                )
                queued.append((device, command))
        if self._broadcast is not None:
            for device, command in queued:
                try:
                    await self._broadcast(
                        f"firmware:{device}",
                        "rollout",
                        {
                            "firmware": _broadcast_record(firmware),
                            "rollout_id": rollout["id"],
                        },
                    )
                    await self._broadcast(
                        f"commands:{device}",
                        "command",
                        {"command": _broadcast_record(command)},
                    )
                except Exception as error:  # noqa: BLE001 - delivery is best-effort after commit.
                    _LOGGER.warning(
                        "Firmware realtime notification failed (%s)",
                        type(error).__name__,
                    )
        return FirmwareRollout(_wire(rollout), targets)

    async def record_rollout_device_status(
        self,
        identity: FirmwareDeviceIdentity,
        rollout_id: str,
        status: RolloutTaskStatus,
        error_message: str | None = None,
    ) -> bool:
        if not is_uuid(rollout_id) or not is_uuid(identity.device_id):
            return False
        async with self._store.transaction():
            rollout = await self._store.find_one_for_update(
                _ROLLOUTS, id=rollout_id, owner_id=identity.owner_id
            )
            if (
                not rollout
                or await self.devices.owner_id(identity.device_id) != identity.owner_id
            ):
                return False
            task = await self._store.find_one(
                _TASKS, rollout_id=rollout_id, device_id=identity.device_id
            )
            if not task:
                return False
            now = _now()
            finished = status in ("completed", "failed")
            await self._store.update(
                _TASKS,
                {
                    "status": status,
                    "error_message": error_message,
                    "completed_at": (task.get("completed_at") or now)
                    if finished
                    else None,
                    "updated_at": now,
                },
                id=task["id"],
            )
            completed = await self._store.count(
                _TASKS, rollout_id=rollout_id, status="completed"
            )
            failed = await self._store.count(
                _TASKS, rollout_id=rollout_id, status="failed"
            )
            target = int(rollout["target_count"])
            ratio = (
                min(100, floor((completed + failed) * 100 / target + 0.5))
                if target
                else 100
            )
            new_status = (
                ("failed" if failed else "completed")
                if completed + failed >= target
                else "active"
            )
            if rollout["status"] == "canceled":
                new_status = "canceled"
            await self._store.update(
                _ROLLOUTS,
                {
                    "completed_count": completed,
                    "failed_count": failed,
                    "progress_percent": ratio,
                    "status": new_status,
                    "updated_at": now,
                },
                id=rollout_id,
                owner_id=identity.owner_id,
            )
            if status == "completed" and (
                firmware := await self.get_firmware_for_owner(
                    identity.owner_id, task["firmware_id"]
                )
            ):
                await self.devices.update_version(
                    identity.owner_id, identity.device_id, firmware["version"], now
                )
        return True
