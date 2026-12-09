"""Verify persistent room roles, concurrent capacity, and transport fanout."""

import asyncio
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.realtime_hub import ConnectedClient, RealtimeHub
from molecule_api.realtime import Realtime
from molecule_api.realtime_rooms import (
    InvalidJoinCodeError,
    RealtimeRooms,
    RoomCapacityExceededError,
    RoomNotFoundError,
    UnauthorizedRoomActionError,
    channel_for,
)
from molecule_api.server import REALTIME_ROOMS, create_app


def _app(database):
    bonds = BondRegistry()
    bonds.bond("database", database)
    hub = RealtimeHub()
    Realtime(bonds).set_provider(hub)
    app = create_app(bonds, [REALTIME_ROOMS])
    return app, bonds.require("realtime-rooms", as_type=RealtimeRooms), hub


async def test_persisted_room_maintains_roles_join_codes_and_capacity(
    resource_database,
):
    app, rooms, _ = _app(resource_database)
    host, guest, outsider = (str(uuid4()) for _ in range(3))
    code = "fixture-join"
    async with app.router.lifespan_context(app):
        with pytest.raises(ValueError, match="positive"):
            await rooms.create_room({"kind": "lesson", "ownerId": host, "capacity": 0})
        room = await rooms.create_room(
            {"kind": "lesson", "ownerId": host, "capacity": 2, "joinCode": code}
        )
        identifier = room["id"]
        assert room["isPublic"] is False
        assert (await rooms.assert_can_act(identifier, host, "host"))["role"] == "host"
        with pytest.raises(InvalidJoinCodeError):
            await rooms.join_room(identifier, outsider, "invalid")
        listed = await asyncio.gather(
            *(rooms.join_room(identifier, guest, code) for _ in range(7))
        )
        assert all(member["role"] == "guest" for member in listed)
        assert len(await rooms.list_members(identifier)) == 2
        with pytest.raises(UnauthorizedRoomActionError):
            await rooms.assert_can_act(identifier, guest, "host")
        with pytest.raises(RoomCapacityExceededError):
            await rooms.join_room(identifier, outsider, code)
        await rooms.leave_room(identifier, guest)
        assert (await rooms.join_room(identifier, outsider, code))["role"] == "guest"
        await rooms.close_room(identifier)
        assert await rooms.list_members(identifier) == []
        with pytest.raises(RoomNotFoundError):
            await rooms.join_room(identifier, outsider, code)


async def test_room_subscriptions_fan_out_and_unsubscribe_on_each_transport_channel(
    resource_database,
):
    app, rooms, hub = _app(resource_database)
    frames, observed = [], []

    async def send(event, data):
        frames.append((event, data))

    async def close():
        pass

    async with app.router.lifespan_context(app):
        room = await rooms.create_room({"kind": "lesson", "ownerId": str(uuid4())})
        identifier = room["id"]
        channel = channel_for(identifier)
        connection = await hub.connect(ConnectedClient(send, close, {}, {}))
        await hub.join_by_name(connection, channel)
        assert frames[0][0] == "molecule:joined"
        remove = rooms.subscribe(identifier, observed.append)
        remove_other = rooms.subscribe(
            str(uuid4()), lambda event: observed.append(("foreign", event))
        )
        sent = datetime(2026, 12, 1, 12, tzinfo=UTC)
        result = await rooms.broadcast(
            identifier, {"kind": "quiz", "payload": {"step": 2}, "sentAt": sent}
        )
        assert result["sentAt"] == sent
        record = frames[-1]
        assert record == (
            "quiz",
            {
                "roomId": identifier,
                "payload": {"step": 2},
                "sentAt": "2026-12-01T12:00:00.000Z",
            },
        )
        packet = {
            "event": "molecule:room-send",
            "data": {"room": channel, "event": record[0], "data": record[1]},
        }
        await hub.receive(connection, packet)
        assert observed == [result]
        remove()
        remove()
        remove_other()
        await hub.receive(connection, packet)
        assert observed == [result]
