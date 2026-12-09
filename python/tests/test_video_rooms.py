"""Video room lifecycle, grants, and recordings over the vendor protocols."""

import json
import os
import time
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import jwt
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.video_rooms_daily import DailyVideoRooms
from molecule_api.bonds.video_rooms_livekit import LiveKitVideoRooms
from molecule_api.http import json_response
from molecule_api.video_rooms import VideoRooms

_JWT_KEY = "fixture-control-signing-key-only-for-tests"
_START = datetime(2026, 12, 6, 11, tzinfo=UTC)


@pytest.fixture
def room_server():
    observed = []
    stamp = int(_START.timestamp())

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def receive(self):
            target = urlsplit(self.path)
            query = parse_qs(target.query)
            size = int(self.headers.get("Content-Length", "0"))
            data = json.loads(self.rfile.read(size)) if size else None
            authorization = self.headers.get("Authorization", "")
            bearer = authorization.removeprefix("Bearer ")
            path = target.path
            is_twirp = path.startswith("/twirp/livekit.")
            grants = None
            if is_twirp:
                claims = jwt.decode(
                    bearer, _JWT_KEY, algorithms=["HS256"], issuer="fixture-control"
                )
                grants = claims["video"]
            observed.append((self.command, path, query, data, grants))

            if (
                is_twirp
                and path.endswith("/CreateRoom")
                and grants == {"roomCreate": True}
            ):
                code, response = (
                    200,
                    {
                        "name": data["name"],
                        "maxParticipants": data.get("maxParticipants", 0),
                    },
                )
            elif (
                is_twirp
                and path.endswith("/ListRooms")
                and grants == {"roomList": True}
            ):
                code, response = (
                    200,
                    {
                        "rooms": [
                            {"name": "wrong"},
                            {"name": "twirp-room", "active_recording": True},
                        ]
                    },
                )
            elif (
                is_twirp
                and path.endswith("/DeleteRoom")
                and grants == {"roomCreate": True}
            ):
                code, response = 404, {"code": "not_found"}
            elif (
                is_twirp
                and path.endswith("/ListEgress")
                and grants == {"roomRecord": True}
            ):
                code, response = (
                    200,
                    {
                        "items": [
                            {
                                "egressId": "file",
                                "roomName": data["roomName"],
                                "status": "EGRESS_COMPLETE",
                                "startedAt": str(stamp * 10**9),
                                "fileResults": [
                                    {
                                        "duration": "2500000000",
                                        "location": "https://example.org/fixture.mp4",
                                    }
                                ],
                            },
                            {
                                "egress_id": "working",
                                "room_name": data["roomName"],
                                "status": 1,
                            },
                            {
                                "egress_id": "aborted",
                                "room_name": data["roomName"],
                                "status": "EGRESS_ABORTED",
                            },
                        ]
                    },
                )
            elif is_twirp or bearer != "fixture-daily":
                code, response = 403, {"message": "fixture-redacted-detail"}
            elif path == "/v1/rooms" and self.command == "POST":
                code, response = (
                    200,
                    {
                        "name": data.get("name", "server-name"),
                        "url": "https://example.org/room",
                        "privacy": data.get("privacy", "public"),
                        "config": {
                            key: value
                            for key, value in data.get("properties", {}).items()
                            if value is not None
                        },
                    },
                )
            elif path == "/v1/rooms/Fixture%20room" and self.command == "GET":
                code, response = (
                    200,
                    {"name": "Fixture room", "url": "https://example.org/room"},
                )
            elif path == "/v1/meeting-tokens":
                code, response = 200, {"token": "fixture-join-token"}
            elif path == "/v1/recordings":
                code, response = (
                    200,
                    {
                        "data": [
                            {
                                "id": "upload",
                                "room_name": query["room_name"][0],
                                "status": "finished",
                                "start_ts": stamp,
                                "duration": 12,
                                "download_link": "https://example.org/daily.mp4",
                            },
                            {
                                "id": "failed",
                                "room_name": query["room_name"][0],
                                "status": "canceled",
                            },
                        ]
                    },
                )
            else:
                code, response = 404, {}
            body = json.dumps(response).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = do_DELETE = receive

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", observed
        finally:
            server.shutdown()
            worker.join()


async def test_daily_via_bond_with_room_tokens_and_recordings(room_server):
    url, observed = room_server
    rooms = VideoRooms(BondRegistry())
    assert not rooms.has_provider()
    with pytest.raises(LookupError):
        await rooms.get_room("missing")
    daily = DailyVideoRooms(api_key="fixture-daily", base_url=url + "/v1")
    rooms.set_provider(daily)
    try:
        result = await rooms.create_room(
            {
                "name": "Fixture room",
                "privacy": "private",
                "recording": True,
                "maxParticipants": 4,
                "expiresAt": _START,
            }
        )
        assert result == {
            "name": "Fixture room",
            "url": "https://example.org/room",
            "privacy": "private",
            "recording": True,
            "maxParticipants": 4,
            "expiresAt": _START,
        }
        assert observed[-1][3] == {
            "name": "Fixture room",
            "privacy": "private",
            "properties": {
                "exp": int(_START.timestamp()),
                "max_participants": 4,
                "enable_recording": "cloud",
            },
        }
        disabled = await rooms.create_room({"name": "unrecorded", "recording": False})
        assert disabled["recording"] is False
        assert observed[-1][3] == {
            "name": "unrecorded",
            "properties": {"enable_recording": None},
        }
        assert (await rooms.get_room("Fixture room"))["name"] == "Fixture room"
        assert await rooms.get_room("missing") is None
        await rooms.delete_room("missing")
        token = await rooms.create_meeting_token(
            "Fixture room", {"isOwner": False, "userName": "Guest", "expiresAt": _START}
        )
        assert token == "fixture-join-token" and observed[-1][3] == {
            "properties": {
                "room_name": "Fixture room",
                "exp": int(_START.timestamp()),
                "is_owner": False,
                "user_name": "Guest",
            }
        }
        recordings = await rooms.list_recordings("Fixture / room")
        assert recordings[0] == {
            "id": "upload",
            "roomName": "Fixture / room",
            "status": "ready",
            "startedAt": _START,
            "duration": 12,
            "downloadUrl": "https://example.org/daily.mp4",
        }
        assert recordings[1]["status"] == "failed"
    finally:
        await daily.close()


async def test_daily_matches_original_room_and_recording_contract(
    room_server, run_original_provider
):
    url, received = room_server
    reference = await run_original_provider(
        "bonds/video-rooms/daily-co",
        """
        const rooms = provider.createProvider({baseUrl:data.url, apiKey:'fixture-daily'});
        const date = new Date(data.date);
        const result = [
          await rooms.createRoom({}),
          await rooms.createRoom({name:'Fixture room', privacy:'private', recording:false,
                                  maxParticipants:4, expiresAt:date}),
          await rooms.getRoom('Fixture room'),
          await rooms.getRoom('missing'),
          await rooms.createMeetingToken('Fixture room'),
          await rooms.createMeetingToken('Fixture room', {isOwner:false, userName:'Guest', expiresAt:date}),
          await rooms.listRecordings('Fixture / room'),
          await rooms.deleteRoom('missing'),
        ];
        process.stdout.write(JSON.stringify(result));
        """,
        {"url": url + "/v1", "date": _START.isoformat()},
        fixtures=(os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"),),
    )
    expected_wire = received.copy()
    received.clear()
    rooms = DailyVideoRooms(api_key="fixture-daily", base_url=url + "/v1")
    try:
        actual = [
            await rooms.create_room({}),
            await rooms.create_room(
                {
                    "name": "Fixture room",
                    "privacy": "private",
                    "recording": False,
                    "maxParticipants": 4,
                    "expiresAt": _START,
                }
            ),
            await rooms.get_room("Fixture room"),
            await rooms.get_room("missing"),
            await rooms.create_meeting_token("Fixture room"),
            await rooms.create_meeting_token(
                "Fixture room",
                {"isOwner": False, "userName": "Guest", "expiresAt": _START},
            ),
            await rooms.list_recordings("Fixture / room"),
            await rooms.delete_room("missing"),
        ]
    finally:
        await rooms.close()
    assert json.loads(json_response(actual).body) == reference
    assert received == expected_wire


async def test_livekit_wire_grants_join_tokens_and_egress(room_server):
    url, requests = room_server
    discovered = []

    def output(room):
        discovered.append(room)
        return {"room": {"fileOutputs": [{"filepath": "fixture/{room_name}.mp4"}]}}

    now = int(time.time())
    livekit = LiveKitVideoRooms(
        host=url,
        api_key="fixture-control",
        api_secret=_JWT_KEY,
        recording_egress=output,
        now=lambda: now,
    )
    rooms = VideoRooms(BondRegistry())
    rooms.set_provider(livekit)
    try:
        expiry = datetime.fromtimestamp(now + 120, UTC)
        room = await rooms.create_room(
            {
                "name": "twirp-room",
                "expiresAt": expiry,
                "maxParticipants": 7,
                "recording": True,
            }
        )
        assert (
            room["url"] == url.replace("http://", "ws://")
            and room["privacy"] == "private"
        )
        assert (
            room["expiresAt"] == expiry
            and room["maxParticipants"] == 7
            and room["recording"]
        )
        assert discovered == ["twirp-room"]
        assert requests[-1][3]["emptyTimeout"] == 120 and "egress" in requests[-1][3]
        owner = jwt.decode(
            room["token"], _JWT_KEY, algorithms=["HS256"], issuer="fixture-control"
        )
        assert owner["exp"] == now + 120 and owner["video"]["roomAdmin"] is True
        guest_token = await rooms.create_meeting_token(
            "twirp-room", {"userName": "Guest"}
        )
        guest = jwt.decode(
            guest_token, _JWT_KEY, algorithms=["HS256"], issuer="fixture-control"
        )
        assert (
            guest["sub"] == guest["name"] == "Guest" and guest["exp"] == now + 6 * 3600
        )
        assert guest["video"] == {
            "room": "twirp-room",
            "roomJoin": True,
            "roomAdmin": False,
            "canPublish": True,
            "canSubscribe": True,
            "canPublishData": True,
            "canUpdateOwnMetadata": False,
        }
        assert (await rooms.get_room("twirp-room"))["recording"] is True
        assert await rooms.get_room("missing") is None
        await rooms.delete_room("missing")
        recordings = await rooms.list_recordings("twirp-room")
        assert recordings[0] == {
            "id": "file",
            "roomName": "twirp-room",
            "status": "ready",
            "startedAt": _START,
            "duration": 2.5,
            "downloadUrl": "https://example.org/fixture.mp4",
        }
        assert [row["status"] for row in recordings[1:]] == ["processing", "failed"]
        with pytest.raises(ValueError, match="private room privacy"):
            await rooms.create_room({"privacy": "public"})
    finally:
        await livekit.close()


async def test_provider_configuration_and_redacted_errors(room_server, monkeypatch):
    url, _ = room_server
    monkeypatch.delenv("DAILY_CO_API_KEY", raising=False)
    monkeypatch.delenv("LIVEKIT_URL", raising=False)
    daily = DailyVideoRooms(base_url=url + "/v1")
    try:
        with pytest.raises(VendorError, match="DAILY_CO_API_KEY"):
            await daily.get_room("missing")
        monkeypatch.setenv("DAILY_CO_API_KEY", "synthetic-invalid")
        with pytest.raises(VendorError, match="HTTP 403") as error:
            await daily.get_room("missing")
        assert "fixture-redacted-detail" not in str(error.value)
    finally:
        await daily.close()
    livekit = LiveKitVideoRooms()
    try:
        with pytest.raises(ValueError, match="egress output"):
            await livekit.create_room({"recording": True})
        with pytest.raises(VendorError, match="LIVEKIT_URL"):
            await livekit.get_room("missing")
    finally:
        await livekit.close()


@pytest.mark.parametrize("live", [False, True], ids=["twirp-fixture", "live-server"])
@pytest.mark.filterwarnings(
    "ignore:The HMAC key is:jwt.warnings.InsecureKeyLengthWarning"
)
async def test_livekit_matches_original_sdk_through_twirp(
    live, room_server, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_LIVEKIT_JS_DIR")
    if not fixture:
        pytest.skip("The pinned LiveKit JavaScript SDK fixture is required")
    host, received = room_server
    port = os.getenv("MOLECULE_TEST_LIVEKIT_PORT")
    if live and not port:
        pytest.skip("The local LiveKit server is opt-in")
    api_key, api_secret = "fixture-control", _JWT_KEY
    name = "twirp-room"
    if live:
        host = f"http://127.0.0.1:{port}"
        api_key, api_secret = "devkey", "secret"
        name = "cross-language-" + uuid4().hex
    expires = datetime.now(UTC).replace(microsecond=0) + timedelta(minutes=5)
    reference = await run_original_provider(
        "bonds/video-rooms/livekit",
        """
        const {createHmac, timingSafeEqual} = await import('node:crypto');
        const agent = provider.createProvider(data.config);
        function claims(token) {
          const [header, body, signature] = token.split('.');
          const expected = createHmac('sha256', data.config.apiSecret).update(`${header}.${body}`).digest();
          if (!timingSafeEqual(expected, Buffer.from(signature,'base64url'))) throw new Error('Invalid signature');
          const parsed = JSON.parse(Buffer.from(body,'base64url'));
          if (parsed.iss !== data.config.apiKey || parsed.exp <= Date.now()/1000) throw new Error('Invalid claims');
          return {video:parsed.video, ...(parsed.name ? {name:parsed.name,sub:parsed.sub} : {})};
        }
        const {token, ...created} = await agent.createRoom({name:data.name,maxParticipants:8,
          privacy:'private',expiresAt:new Date(data.expires)});
        const found = await agent.getRoom(data.name);
        const guest = await agent.createMeetingToken(data.name,{userName:'Guest',isOwner:false});
        const recordings = data.live ? [] : await agent.listRecordings(data.name);
        await agent.deleteRoom(data.name);
        await agent.deleteRoom(data.name);
        const missing = await agent.getRoom(data.live ? data.name : 'missing');
        process.stdout.write(JSON.stringify({created,found,owner:claims(token),guest:claims(guest),recordings,missing}));
        """,
        {
            "config": {"host": host, "apiKey": api_key, "apiSecret": api_secret},
            "expires": expires.isoformat(),
            "name": name,
            "live": live,
        },
        fixtures=(fixture, os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")),
    )
    expected_wire = received.copy()
    received.clear()
    provider = LiveKitVideoRooms(host=host, api_key=api_key, api_secret=api_secret)
    try:
        room = await provider.create_room(
            {
                "name": name,
                "maxParticipants": 8,
                "privacy": "private",
                "expiresAt": expires,
            }
        )
        found = await provider.get_room(name)
        guest_token = await provider.create_meeting_token(
            name, {"userName": "Guest", "isOwner": False}
        )
        recordings = [] if live else await provider.list_recordings(name)
        await provider.delete_room(name)
        await provider.delete_room(name)
        missing = await provider.get_room(name if live else "missing")
    finally:
        if live:
            await provider.delete_room(name)
        await provider.close()
    owner = jwt.decode(
        room.pop("token"), api_secret, algorithms=["HS256"], issuer=api_key
    )
    guest = jwt.decode(guest_token, api_secret, algorithms=["HS256"], issuer=api_key)
    assert (
        json.loads(
            json_response(
                {
                    "created": room,
                    "found": found,
                    "owner": {"video": owner["video"]},
                    "guest": {key: guest[key] for key in ("name", "sub", "video")},
                    "recordings": recordings,
                    "missing": missing,
                }
            ).body
        )
        == reference
    )
    if not live:
        for actual, original in zip(received, expected_wire, strict=True):
            # The SDK computes the room expiration using its own wall clock.
            if actual[1].endswith("/CreateRoom"):
                assert (
                    abs(actual[3].pop("emptyTimeout") - original[3].pop("emptyTimeout"))
                    <= 1
                )
            assert actual == original


@pytest.mark.skipif(
    not os.getenv("MOLECULE_TEST_LIVEKIT_PORT"), reason="Local LiveKit is opt-in"
)
@pytest.mark.filterwarnings(
    "ignore:The HMAC key is:jwt.warnings.InsecureKeyLengthWarning"
)
async def test_local_livekit_room_lifecycle():
    url = "http://127.0.0.1:" + os.environ["MOLECULE_TEST_LIVEKIT_PORT"]
    livekit = LiveKitVideoRooms(host=url, api_key="devkey", api_secret="secret")
    name = "local-molecule-" + uuid4().hex
    try:
        room = await livekit.create_room(
            {
                "name": name,
                "maxParticipants": 8,
                "expiresAt": datetime.now(UTC) + timedelta(minutes=5),
            }
        )
        assert room["name"] == name and room["maxParticipants"] == 8
        assert (await livekit.get_room(name))["name"] == name
        claims = jwt.decode(
            room["token"], "secret", algorithms=["HS256"], issuer="devkey"
        )
        assert claims["video"]["roomJoin"] and claims["video"]["room"] == name
        await livekit.delete_room(name)
        await livekit.delete_room(name)
        assert await livekit.get_room(name) is None
    finally:
        await livekit.close()
