"""Booking wire contracts and overlapping writes across the SQL bonds."""

import asyncio
import secrets
from datetime import UTC, datetime
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.http import ApiError
from molecule_api.resources.bookings import BookingInput, Bookings, RescheduleInput
from molecule_api.server import BOOKING, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_booking_resource_lock_serializes_create_and_reschedule(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [BOOKING])
    bookings = bonds.require("booking", as_type=Bookings)
    users = [str(uuid4()) for _ in range(4)]
    body = BookingInput(
        resourceType="room",
        resourceId="blue",
        startTime="2027-01-05T10:00:00Z",
        duration=45,
    )
    async with app.router.lifespan_context(app):
        results = await asyncio.gather(
            *(bookings.create(user, body) for user in users), return_exceptions=True
        )
        assert sum(isinstance(result, dict) for result in results) == 1
        assert (
            sum(
                isinstance(result, ApiError) and result.status == 409
                for result in results
            )
            == 3
        )
        winner = next(result for result in results if isinstance(result, dict))
        second = await bookings.create(
            users[0], body.model_copy(update={"startTime": "2027-01-05T10:45:00Z"})
        )
        assert second["startTime"] == datetime(2027, 1, 5, 10, 45, tzinfo=UTC)
        alternative = RescheduleInput(startTime="2027-01-05T13:00:00Z")
        results = await asyncio.gather(
            bookings.reschedule(winner["id"], winner["userId"], alternative),
            bookings.reschedule(second["id"], second["userId"], alternative),
            return_exceptions=True,
        )
        assert sum(isinstance(result, dict) for result in results) == 1
        assert (
            sum(
                isinstance(result, ApiError) and result.status == 409
                for result in results
            )
            == 1
        )


def test_booking_routes_availability_lifecycle_owner_and_pagination(resource_database):
    app = create_app(_bonds(resource_database), [USER, BOOKING])
    with TestClient(app) as client:
        auth = []
        for username in ("booking-owner", "booking-other"):
            signup = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert signup.status_code == 201
            auth.append({"Authorization": f"Bearer {signup.json()['accessToken']}"})
        client.cookies.clear()
        owner, other = auth
        path = "/api/bookings"
        day = path + "/availability/appointment/blue?date=2027-03-04&duration=60"
        body = {
            "resourceType": "appointment",
            "resourceId": "blue",
            "startTime": "2027-03-04T12:00:00+02:00",
            "duration": 90,
            "notes": "Window",
            "metadata": {"source": "test"},
        }
        assert client.get(path).status_code == 401
        assert client.get(day, headers=owner).json()[2]["available"] is True
        assert (
            client.post(path, headers=owner, json={**body, "duration": 0}).json()[
                "errorKey"
            ]
            == "booking.error.invalidDuration"
        )
        created = client.post(path, headers=owner, json=body)
        assert created.status_code == 201
        booking = created.json()
        assert (booking["status"], booking["startTime"], booking["endTime"]) == (
            "pending",
            "2027-03-04T10:00:00.000Z",
            "2027-03-04T11:30:00.000Z",
        )
        avail = client.get(day, headers=owner).json()
        assert len(avail) == 12 and [slot["available"] for slot in avail[:5]] == [
            True,
            True,
            False,
            False,
            True,
        ]
        item = path + "/" + booking["id"]
        assert client.get(item, headers=other).status_code == 403
        assert client.get(path, headers=other).json()["total"] == 0
        assert client.post(path, headers=other, json=body).status_code == 409
        assert client.get(
            path,
            headers=owner,
            params={
                "from": booking["startTime"],
                "to": booking["startTime"],
                "status": "pending",
                "limit": 1,
            },
        ).json() == {
            "data": [booking],
            "total": 1,
            "page": 1,
            "limit": 1,
        }
        assert (
            client.post(item + "/confirm", headers=owner).json()["status"]
            == "confirmed"
        )
        moved = client.put(
            item + "/reschedule",
            headers=owner,
            json={"startTime": "2027-03-04T18:00:00Z"},
        ).json()
        assert (
            moved["duration"] == 90 and moved["endTime"] == "2027-03-04T19:30:00.000Z"
        )
        cancelled = client.post(
            item + "/cancel", headers=owner, json={"reason": "Changed plans"}
        ).json()
        assert cancelled["metadata"] == {
            "source": "test",
            "cancellationReason": "Changed plans",
        }
        assert client.post(item + "/complete", headers=owner).status_code == 409
        assert all(slot["available"] for slot in client.get(day, headers=owner).json())
        second = client.post(path, headers=owner, json=body).json()
        second_path = path + "/" + second["id"]
        assert client.post(second_path + "/confirm", headers=owner).status_code == 200
        assert (
            client.post(second_path + "/complete", headers=owner).json()["status"]
            == "completed"
        )
        assert (
            client.put(
                second_path + "/reschedule",
                headers=owner,
                json={"startTime": body["startTime"]},
            ).status_code
            == 409
        )


async def test_booking_routes_match_original_sqlite_resource(compare_mounted_resource):
    booking = {
        "resourceType": "appointment",
        "resourceId": "blue",
        "startTime": "2027-03-04T10:00:00.000Z",
        "duration": 90,
        "notes": "Fixture window",
        "metadata": {"source": "fixture"},
    }
    availability = "/availability/appointment/blue?date=2027-03-04&duration=60"
    cases = [
        ["GET", "", "none", None],
        ["GET", availability, "owner", None],
        ["POST", "", "owner", {**booking, "duration": 0}],
        ["POST", "", "owner", booking],
        ["GET", "/:id", "owner", None],
        ["GET", "/:id", "observer", None],
        ["GET", "", "observer", None],
        ["GET", "?status=pending&page=1&limit=1", "owner", None],
        ["POST", "", "observer", booking],
        ["GET", availability, "owner", None],
        ["POST", "/:id/confirm", "owner", None],
        ["PUT", "/:id/reschedule", "owner", {"startTime": "2027-03-04T18:00:00.000Z"}],
        ["POST", "/:id/cancel", "owner", {"reason": "Changed plans"}],
        ["POST", "/:id/complete", "owner", None],
        ["GET", availability, "owner", None],
        ["POST", "", "owner", booking],
        ["POST", "/:id/confirm", "owner", None],
        ["POST", "/:id/complete", "owner", None],
        ["GET", "/:id", "owner", None],
        ["PUT", "/:id/reschedule", "owner", {"startTime": booking["startTime"]}],
    ]
    await compare_mounted_resource("booking", None, "bookings.sql", BOOKING, cases)
