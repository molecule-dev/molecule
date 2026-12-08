"""The Zoom HTTP and OAuth contracts through a real local receiver."""

import asyncio
import base64
import json
import os
from datetime import UTC, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.video_meetings_zoom import ZoomVideoMeetings
from molecule_api.http import json_response
from molecule_api.video_meetings import VideoMeetings


@pytest.fixture
def zoom_server():
    requests = []
    meeting = {
        "id": 42,
        "topic": "Team call",
        "join_url": "https://example.org/participants/42",
        "start_url": "https://example.org/host/42",
        "start_time": "2027-03-01T08:00:00Z",
        "type": 8,
        "duration": 45,
        "settings": {"host_video": False, "private_setting": "fixture"},
    }

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self):
            target = urlsplit(self.path)
            query = parse_qs(target.query)
            size = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(size)) if size else None
            auth = self.headers.get("Authorization", "")
            requests.append((self.command, target.path, query, payload, auth))
            if target.path == "/oauth/token":
                required = (
                    "Basic "
                    + base64.b64encode(b"fixture-client:fixture-secret").decode()
                )
                if auth == required and query == {
                    "grant_type": ["account_credentials"],
                    "account_id": ["fixture / account"],
                }:
                    code, data = (
                        200,
                        {"access_token": "fixture-oauth", "expires_in": 120},
                    )
                else:
                    code, data = 401, {"message": "Fixture rejected"}
            elif auth not in {"Bearer fixture-oauth", "Bearer fixture-user"}:
                code, data = 401, {"message": "Fixture rejected"}
            elif self.command == "POST" and target.path.endswith("/meetings"):
                code, data = 201, meeting
            elif target.path == "/v2/meetings/42":
                if self.command == "PATCH":
                    meeting["topic"] = payload["topic"]
                    code, data = 204, None
                elif self.command == "DELETE":
                    code, data = 204, None
                else:
                    code, data = 200, meeting
            elif target.path == "/v2/users/me/meetings":
                code, data = (
                    200,
                    {
                        "meetings": [{**meeting, "type": 3}],
                        "next_page_token": "opaque+/=",
                    },
                )
            elif target.path.endswith("/bad-response"):
                code, data = 502, {"message": "fixture-sensitive-upstream-text"}
            else:
                code, data = 404, {"message": "Missing meeting"}
            body = json.dumps(data).encode() if data is not None else b""
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = do_PATCH = do_DELETE = respond

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            worker.join()


async def test_zoom_account_auth_caching_and_meeting_lifecycle(zoom_server):
    url, requests = zoom_server
    clock = [100.0]
    zoom = ZoomVideoMeetings(
        account_id="fixture / account",
        client_id="fixture-client",
        client_secret="fixture-secret",
        base_url=url + "/v2",
        oauth_url=url + "/oauth/token",
        now=lambda: clock[0],
    )
    videos = VideoMeetings(BondRegistry())
    assert not videos.has_provider()
    with pytest.raises(LookupError):
        videos.get_provider()
    videos.set_provider(zoom)
    try:
        start = datetime(2027, 3, 1, 10, tzinfo=timezone(timedelta(hours=2)))
        created = await videos.create_meeting(
            {
                "topic": "Team call",
                "type": "recurring",
                "startTime": start,
                "durationMinutes": 45,
                "settings": {
                    "hostVideo": False,
                    "waitingRoom": True,
                    "extra": {"private_setting": "fixture"},
                },
            },
            "person+tag@example.org",
        )
        assert (
            videos.has_provider()
            and created["id"] == "42"
            and created["meetingCode"] == "42"
        )
        assert created["startTime"] == datetime(2027, 3, 1, 8, tzinfo=UTC)
        assert (
            created["joinUrl"] != created["startUrl"] and created["type"] == "recurring"
        )
        assert created["settings"] == {
            "hostVideo": False,
            "extra": {"private_setting": "fixture"},
        }
        _, path, _, payload, _ = requests[1]
        assert path == "/v2/users/person%2Btag%40example.org/meetings"
        assert payload == {
            "topic": "Team call",
            "type": 8,
            "start_time": "2027-03-01T08:00:00.000Z",
            "duration": 45,
            "settings": {
                "host_video": False,
                "waiting_room": True,
                "private_setting": "fixture",
            },
        }
        updated = await videos.update_meeting("42", {"topic": "Revised"})
        assert updated["topic"] == "Revised" and requests[-2][0] == "PATCH"
        assert requests[-2][3] == {"topic": "Revised"}
        assert (await videos.get_meeting("missing")) is None
        await videos.delete_meeting("42")
        await videos.delete_meeting("missing")
        first_page = await videos.list_meetings(
            "me", {"type": "instant", "pageSize": 7, "pageToken": "token+/="}
        )
        assert (
            first_page["nextPageToken"] == "opaque+/="
            and first_page["meetings"][0]["type"] == "recurring"
        )
        assert requests[-1][2] == {
            "type": ["live"],
            "page_size": ["7"],
            "next_page_token": ["token+/="],
        }
        assert sum(row[1] == "/oauth/token" for row in requests) == 1
        clock[0] = 161
        await asyncio.gather(*(videos.get_meeting("42") for _ in range(5)))
        assert sum(row[1] == "/oauth/token" for row in requests) == 2
    finally:
        await zoom.close()


async def test_zoom_external_token_and_redacted_failures(zoom_server, monkeypatch):
    url, requests = zoom_server
    for key in ("ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("ZOOM_BASE_URL", url + "/v2")
    zoom = ZoomVideoMeetings.from_environment()
    try:
        with pytest.raises(VendorError, match="Configure Zoom") as error:
            await zoom.get_meeting("42")
        assert error.value.code == "MISSING_API_KEY" and requests == []
    finally:
        await zoom.close()

    async def resolve():
        return "fixture-user"

    zoom = ZoomVideoMeetings(access_token=resolve, base_url=url + "/v2")
    try:
        await zoom.create_meeting({"topic": "Instant"})
        assert requests[0][3] == {"topic": "Instant", "type": 1}
        with pytest.raises(VendorError, match="HTTP 502") as error:
            await zoom.get_meeting("bad-response")
        assert "fixture-sensitive-upstream-text" not in str(error.value)
        assert all(
            path != "/oauth/token" and auth == "Bearer fixture-user"
            for _, path, _, _, auth in requests
        )
    finally:
        await zoom.close()


async def test_zoom_matches_original_oauth_and_meeting_contract(
    zoom_server, run_original_provider
):
    url, received = zoom_server
    reference = await run_original_provider(
        "bonds/video-meetings/zoom",
        """
        let clock = 100_000;
        const credentials = {accountId:'fixture / account', clientId:'fixture-client', clientSecret:'fixture-secret'};
        const zoom = provider.createProvider({...data, ...credentials, now:() => clock});
        const created = await zoom.createMeeting({topic:'Team call', startTime:new Date('2027-03-01T10:00:00+02:00'),
          type:'recurring', durationMinutes:45, settings:{hostVideo:false,waitingRoom:true,extra:{private_setting:'fixture'}}},
          'person+tag@example.org');
        const revised = await zoom.updateMeeting('42', {topic:'Revised'});
        const found = await zoom.getMeeting('42');
        const missing = await zoom.getMeeting('missing');
        await zoom.deleteMeeting('42');
        await zoom.deleteMeeting('missing');
        const list = await zoom.listMeetings('me', {type:'instant',pageSize:7,pageToken:'token+/='});
        clock = 161_000;
        await zoom.updateMeeting('42', {topic:'Team call'});
        const user = provider.createProvider({...data,accessToken:() => 'fixture-user'});
        const userMeeting = await user.createMeeting({topic:'Instant'});
        process.stdout.write(JSON.stringify([created,revised,found,missing,list,userMeeting]));
        """,
        {"baseUrl": url + "/v2", "oauthUrl": url + "/oauth/token"},
        fixtures=(os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"),),
    )
    expected_wire = received.copy()
    received.clear()
    clock = [100.0]
    zoom = ZoomVideoMeetings(
        account_id="fixture / account",
        client_id="fixture-client",
        client_secret="fixture-secret",
        base_url=url + "/v2",
        oauth_url=url + "/oauth/token",
        now=lambda: clock[0],
    )
    user = ZoomVideoMeetings(access_token=lambda: "fixture-user", base_url=url + "/v2")
    try:
        created = await zoom.create_meeting(
            {
                "topic": "Team call",
                "startTime": datetime.fromisoformat("2027-03-01T10:00:00+02:00"),
                "type": "recurring",
                "durationMinutes": 45,
                "settings": {
                    "hostVideo": False,
                    "waitingRoom": True,
                    "extra": {"private_setting": "fixture"},
                },
            },
            "person+tag@example.org",
        )
        revised = await zoom.update_meeting("42", {"topic": "Revised"})
        found = await zoom.get_meeting("42")
        missing = await zoom.get_meeting("missing")
        await zoom.delete_meeting("42")
        await zoom.delete_meeting("missing")
        page = await zoom.list_meetings(
            "me", {"type": "instant", "pageSize": 7, "pageToken": "token+/="}
        )
        clock[0] = 161
        await zoom.update_meeting("42", {"topic": "Team call"})
        user_meeting = await user.create_meeting({"topic": "Instant"})
    finally:
        await user.close()
        await zoom.close()
    assert (
        json.loads(
            json_response([created, revised, found, missing, page, user_meeting]).body
        )
        == reference
    )
    assert [item[:4] for item in received] == [item[:4] for item in expected_wire]
    assert len(received) == len(expected_wire) and all(
        actual[4] == original[4]
        for actual, original in zip(received, expected_wire, strict=True)
    )
