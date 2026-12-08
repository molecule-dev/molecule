"""Exercise private meeting records and their action items with both databases."""

import secrets

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.server import MEETING, USER, create_app


def test_meeting_and_action_item_lifecycle(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    with TestClient(create_app(bonds, [USER, MEETING])) as client:

        def sign_up(username):
            response = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert response.status_code == 201
            client.cookies.clear()
            return {"Authorization": "Bearer " + response.json()["accessToken"]}

        owner, visitor = sign_up("meeting-owner"), sign_up("meeting-visitor")
        path = "/api/meetings"
        assert client.get(path).status_code == 401
        bad = client.post(
            path,
            headers=owner,
            json={
                "title": "Meeting",
                "attendees": [{"name": "Guest", "email": "invalid"}],
            },
        )
        assert bad.status_code == 400
        scheduled = client.post(
            path,
            headers=owner,
            json={
                "title": "Planning",
                "scheduled_at": "2027-02-01T10:00:00+02:00",
                "attendees": [
                    {"name": "Guest", "email": "guest@example.org"},
                    {"name": "Owner"},
                ],
            },
        )
        assert scheduled.status_code == 201
        record = scheduled.json()
        assert (
            record["status"] == "scheduled"
            and record["scheduled_at"] == "2027-02-01T08:00:00.000Z"
        )
        assert record["attendees"] == [
            {"name": "Guest", "email": "guest@example.org"},
            {"name": "Owner"},
        ]
        second = client.post(path, headers=owner, json={"title": "Past meeting"}).json()
        assert second["status"] == "completed" and second["attendees"] == []
        assert client.get(path, headers=visitor).json() == {"data": [], "total": 0}
        assert client.get(
            path, headers=owner, params={"status": "scheduled"}
        ).json() == {"data": [record], "total": 1}
        assert (
            client.get(path, headers=owner, params={"page": 2, "limit": 1}).json()[
                "total"
            ]
            == 2
        )

        current = path + "/" + record["id"]
        other = path + "/" + second["id"]
        assert client.get(current, headers=visitor).status_code == 404
        assert (
            client.put(
                current, headers=visitor, json={"title": "Foreign edit"}
            ).status_code
            == 404
        )
        assert client.delete(current, headers=visitor).status_code == 404
        updated = client.put(
            current,
            headers=owner,
            json={
                "status": "completed",
                "summary": "Agreed a plan.",
                "attendees": [],
                "recording_url": "https://example.org/meeting.mp4",
                "transcript": "Meeting text",
                "started_at": "2027-02-01T08:00:00.000Z",
                "ended_at": "2027-02-01T08:01:01.500Z",
            },
        )
        assert updated.status_code == 200
        assert (
            updated.json()["duration_seconds"] == 62
            and updated.json()["attendees"] == []
        )
        assert updated.json()["summary"] == "Agreed a plan."

        action_items = current + "/action-items"
        item = client.post(
            action_items,
            headers=owner,
            json={
                "description": "Send the draft",
                "assignee": "Guest",
                "due_date": "2027-02-03",
            },
        )
        assert item.status_code == 201 and item.json()["is_completed"] is False
        assert item.json()["due_date"] == "2027-02-03"
        item_path = action_items + "/" + item.json()["id"]
        assert client.get(action_items, headers=visitor).status_code == 404
        assert (
            client.post(
                action_items, headers=visitor, json={"description": "Foreign item"}
            ).status_code
            == 404
        )
        assert (
            client.put(
                other + "/action-items/" + item.json()["id"],
                headers=owner,
                json={"is_completed": True},
            ).status_code
            == 404
        )
        complete = client.put(
            item_path, headers=owner, json={"is_completed": True, "due_date": None}
        ).json()
        assert complete["is_completed"] is True and complete["due_date"] is None
        assert client.get(action_items, headers=owner).json() == [complete]
        assert client.delete(item_path, headers=owner).status_code == 204
        assert client.get(action_items, headers=owner).json() == []
        kept = client.post(
            action_items, headers=owner, json={"description": "Cascade with meeting"}
        ).json()
        assert client.delete(current, headers=owner).status_code == 204
        assert client.get(action_items, headers=owner).status_code == 404
        assert kept["meeting_id"] == record["id"]


async def test_meeting_routes_match_original_express_resource(compare_mounted_resource):
    scheduled = {
        "title": "Planning",
        "description": "Project roundtable",
        "scheduled_at": "2027-02-01T08:00:00.000Z",
        "attendees": [
            {"name": "Guest", "email": "guest@example.org"},
            {"name": "Owner"},
        ],
    }
    actions = "/:id/action-items"
    item = actions + "/:item"
    cases = [
        ["GET", "", "none", None],
        [
            "POST",
            "",
            "owner",
            {"title": "Bad attendee", "attendees": [{"name": "Guest", "email": "bad"}]},
        ],
        ["POST", "", "owner", scheduled, "id"],
        ["POST", "", "owner", {"title": "Past meeting"}, "second"],
        ["GET", "", "observer", None],
        ["GET", "?status=scheduled", "owner", None],
        ["GET", "?page=2&limit=1", "owner", None],
        ["GET", "/not-an-id", "owner", None],
        ["GET", "/:id", "observer", None],
        ["PUT", "/:id", "observer", {"title": "Foreign edit"}],
        ["DELETE", "/:id", "observer", None],
        [
            "PUT",
            "/:id",
            "owner",
            {
                "status": "completed",
                "summary": "Agreed a plan.",
                "attendees": [],
                "recording_url": "https://example.org/meeting.mp4",
                "transcript": "Meeting text",
                "started_at": "2027-02-01T08:00:00.000Z",
                "ended_at": "2027-02-01T08:01:01.500Z",
            },
        ],
        ["GET", "/:id", "owner", None],
        [
            "POST",
            actions,
            "owner",
            {
                "description": "Send the draft",
                "assignee": "Guest",
                "due_date": "2027-02-03",
            },
            "item",
        ],
        ["GET", actions, "observer", None],
        ["POST", actions, "observer", {"description": "Foreign task"}],
        ["PUT", "/:second/action-items/:item", "owner", {"is_completed": True}],
        ["PUT", item, "owner", {"is_completed": True, "due_date": None}],
        ["GET", actions, "owner", None],
        ["DELETE", item, "owner", None],
        ["GET", actions, "owner", None],
        ["POST", actions, "owner", {"description": "Disappears with meeting"}, "last"],
        ["DELETE", "/:id", "owner", None],
        ["GET", actions, "owner", None],
        ["GET", "/:second/action-items", "owner", None],
    ]
    await compare_mounted_resource(
        "meeting",
        "createMeetingRouter",
        "meetings.sql",
        MEETING,
        cases,
        same_database_engine=True,
    )
