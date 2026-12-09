"""Verify five geolocation bonds against upstream-compatible HTTP fixtures."""

import asyncio
import json
import os
import secrets
import shutil
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds import google_geolocation
from molecule_api.bonds.google_geolocation import GoogleGeolocation
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.mapbox_geolocation import MapboxGeolocation
from molecule_api.bonds.molecule_geolocation import (
    MoleculeGeolocation,
    MoleculeServiceError,
)
from molecule_api.bonds.nominatim import Nominatim
from molecule_api.bonds.photon import Photon
from molecule_api.geolocation import Geolocation

_POINT = {"lat": 59.437, "lng": 24.7536}
_RESULT = {
    **_POINT,
    "formattedAddress": "Tallinn, Estonia",
    "components": {"city": "Tallinn", "countryCode": "EE"},
}


@dataclass(frozen=True)
class _GeocodingStub:
    endpoint: str
    credential: str = field(repr=False)
    state: dict


async def _original_geolocation(
    provider: str, script: str, fixture: dict
) -> dict | None:
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / f"packages/api/bonds/geolocation/{provider}/src/provider.ts"
    )
    if node is None or not source.is_file():
        return None
    hooks = """
      import {registerHooks} from 'node:module';
      registerHooks({
        resolve(name, context, next) {
          if (name === '@molecule/api-secrets') {
            return {url: 'data:text/javascript,export function registerSecrets(){}',
                    shortCircuit: true};
          }
          return next(name === './secrets.js' ? './secrets.ts' : name, context);
        },
      });
    """
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        hooks + script,
        source.as_uri(),
        env={},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    data, _ = await asyncio.wait_for(
        process.communicate(json.dumps(fixture).encode()), 12
    )
    assert process.returncode == 0
    return json.loads(data)


@pytest.fixture
def geo_stub():
    credential = secrets.token_urlsafe(16)
    state = {"requests": [], "status": 200, "google_status": "OK"}
    osm = {
        "lat": "59.437",
        "lon": "24.7536",
        "name": "Town Hall",
        "display_name": "Tallinn, Estonia",
        "place_id": 42,
        "boundingbox": ["59.4", "59.5", "24.7", "24.8"],
        "address": {
            "town": "Tallinn",
            "country": "Estonia",
            "country_code": "ee",
            "ISO3166-2-lvl4": "EE-37",
        },
    }
    photon = {
        "geometry": {"type": "Point", "coordinates": [24.7536, 59.437]},
        "properties": {
            "name": ["", "Town Hall"],
            "city": "Tallinn",
            "country": "Estonia",
            "countrycode": "ee",
            "osm_type": "N",
            "osm_id": 42,
            "extent": [24.7, 59.5, 24.8, 59.4],
        },
    }
    google = {
        "place_id": "google-demo",
        "formatted_address": "Tallinn, Estonia",
        "geometry": {
            "location": _POINT,
            "viewport": {
                "northeast": {"lat": 59.5, "lng": 24.8},
                "southwest": {"lat": 59.4, "lng": 24.7},
            },
        },
        "address_components": [
            {"types": ["locality"], "long_name": "Tallinn", "short_name": "Tallinn"},
            {"types": ["country"], "long_name": "Estonia", "short_name": "EE"},
        ],
    }
    mapbox = {
        "geometry": {"coordinates": [24.7536, 59.437]},
        "bbox": [24.7, 59.4, 24.8, 59.5],
        "properties": {
            "mapbox_id": "mapbox-demo",
            "full_address": "Tallinn, Estonia",
            "context": {
                "place": {"name": "Tallinn"},
                "country": {"name": "Estonia", "country_code": "ee"},
            },
        },
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def reply(self, body, status=200):
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            if status == 429:
                self.send_header("Retry-After", "3")
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            url = urlsplit(self.path)
            query = parse_qs(url.query)
            if url.path.startswith("/maps/"):
                authenticated = query.pop("key", []) == [credential]
            elif url.path.startswith("/search/"):
                authenticated = query.pop("access_token", []) == [credential]
            else:
                authenticated = bool(self.headers.get("User-Agent"))
            state["requests"].append((url.path, query, authenticated))
            if not authenticated or state["status"] != 200:
                self.reply(
                    {"error": credential}, state["status"] if authenticated else 403
                )
                return

            match url.path:
                case "/osm/search":
                    response = [osm]
                case "/osm/reverse":
                    response = osm
                case "/photon/api" | "/photon/reverse":
                    response = {
                        "features": [
                            photon,
                            {
                                **photon,
                                "properties": {"name": "Other", "countrycode": "FI"},
                            },
                            {"geometry": {"coordinates": [None, 59.437]}},
                        ]
                    }
                case "/maps/api/geocode/json":
                    result = google
                    if state.get("google_empty_city"):
                        result = {
                            **google,
                            "address_components": [
                                {"types": ["locality"], "long_name": ""},
                                {
                                    "types": ["sublocality_level_1"],
                                    "long_name": "Fallback",
                                },
                                *google["address_components"],
                            ],
                        }
                    response = {
                        "status": state["google_status"],
                        "results": [result],
                        "error_message": credential,
                    }
                case "/maps/api/place/autocomplete/json":
                    response = {
                        "status": "OK",
                        "predictions": [
                            {
                                "place_id": "google-demo",
                                "description": "Tallinn, Estonia",
                                "structured_formatting": {
                                    "main_text": "Tallinn",
                                    "secondary_text": "Estonia",
                                },
                            },
                            {"place_id": "google-other", "description": "Other"},
                        ],
                    }
                case "/maps/api/timezone/json":
                    response = {
                        "status": "OK",
                        "timeZoneId": "Europe/Tallinn",
                        "timeZoneName": "Eastern European Standard Time",
                        "rawOffset": 7200,
                        "dstOffset": 0,
                    }
                case "/search/geocode/v6/forward" | "/search/geocode/v6/reverse":
                    feature = mapbox
                    if state.get("mapbox_empty_address"):
                        feature = {
                            **mapbox,
                            "properties": {
                                **mapbox["properties"],
                                "full_address": "",
                                "place_formatted": "fallback",
                            },
                        }
                    response = {"features": [feature]}
                case _:
                    response = {
                        "suggestions": [
                            {
                                "mapbox_id": "mapbox-demo",
                                "name": "Tallinn",
                                "full_address": "Tallinn, Estonia",
                            },
                        ]
                    }
            self.reply(response)

        def do_POST(self):
            authorized = self.headers.get("Authorization") == f"Bearer {credential}"
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state["requests"].append((self.path, data, authorized))
            if not authorized or state["status"] != 200:
                status = state["status"] if authorized else 401
                self.reply(
                    {"error": credential, "errorKey": "broker.error.budgetExceeded"},
                    status,
                )
                return
            self.reply([_RESULT])

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield _GeocodingStub(
                f"http://127.0.0.1:{server.server_port}", credential, state
            )
        finally:
            server.shutdown()
            worker.join()


async def test_openstreetmap_geocoding_and_autocomplete(geo_stub):
    endpoint, state = geo_stub.endpoint, geo_stub.state
    geolocation = Geolocation(BondRegistry())
    assert not geolocation.has_provider()
    with pytest.raises(LookupError):
        geolocation.get_provider()
    providers = [
        (
            Nominatim(base_url=f"{endpoint}/osm", language="en", country_codes=["EE"]),
            "Tallinn, 37, Estonia",
        ),
        (
            Photon(base_url=f"{endpoint}/photon", language="en", country_codes=["EE"]),
            "Tallinn, Estonia",
        ),
    ]
    for provider, secondary in providers:
        geolocation.set_provider(provider)
        assert geolocation.has_provider()
        hits = await geolocation.geocode("Town Hall")
        assert len(hits) == 1
        result = hits[0]
        assert result["components"]["countryCode"] == "EE"
        assert result["bounds"]["northeast"] == {"lat": 59.5, "lng": 24.8}
        assert result["bounds"]["southwest"] == {"lat": 59.4, "lng": 24.7}
        assert (await geolocation.reverse_geocode(**_POINT))[0] == result
        suggestions = await geolocation.autocomplete(
            "Town",
            {
                "location": _POINT,
                "countries": ["EE"],
                "radius": 50000,
                "language": "et",
            },
        )
        assert len(suggestions) == 1
        assert suggestions[0]["mainText"] == "Town Hall"
        assert suggestions[0]["secondaryText"] == secondary
        assert suggestions[0]["location"] == _POINT
        assert geolocation.distance(
            {"lat": 0, "lng": 0}, {"lat": 0, "lng": 1}
        ) == pytest.approx(111.1949)
        assert geolocation.distance(
            {"lat": 0, "lng": 0}, {"lat": 0, "lng": 1}, "mi"
        ) == pytest.approx(69.0933)
        with pytest.raises(NotImplementedError, match="timezone"):
            await geolocation.get_timezone(**_POINT)
    assert state["requests"][2][1]["countrycodes"] == ["ee"]
    assert state["requests"][2][1]["bounded"] == ["0"]
    assert state["requests"][-1][1]["zoom"] == ["10"]
    with pytest.raises(NotImplementedError, match="self-hosted"):
        await Nominatim().autocomplete("Town")


@pytest.mark.parametrize("package", ["nominatim", "photon"])
async def test_openstreetmap_bonds_match_original_typescript_on_loopback(geo_stub, package):
    osm = package == "nominatim"
    prefix = "osm" if osm else "photon"
    url = f"{geo_stub.endpoint}/{prefix}"
    config = {"baseUrl": url, "language": "en", "countryCodes": ["EE"], "limit": 20}
    if osm:
        config.update(userAgent="Molecule parity test", email="test@example.invalid")
    options = {
        "language": "et",
        "countries": [],
        "limit": 0,
        "location": {"lat": 0.0, "lng": 179.9},
        "radius": 50000,
    }
    expected = await _original_geolocation(package, """
      import { readFileSync } from 'node:fs';
      const { createProvider } = await import(process.argv[1]);
      const { config, options } = JSON.parse(readFileSync(0, 'utf8'));
      const provider = createProvider(config);
      const forward = await provider.geocode('Town Hall');
      const reverse = await provider.reverseGeocode(-0, 180);
      const suggestions = await provider.autocomplete('Town', options);
      const defaults = await provider.autocomplete('Town');
      const distance = provider.distance({lat: 0, lng: 0}, {lat: 59.437, lng: 24.7536}, 'mi');
      process.stdout.write(JSON.stringify({forward, reverse, suggestions, defaults, distance}));
    """, {"config": config, "options": options})
    if expected is None:
        pytest.skip("Node and the original TypeScript geolocation provider are required")
    requests = list(geo_stub.state["requests"])
    geo_stub.state["requests"].clear()
    native = (
        Nominatim(base_url=url, language="en", country_codes=["EE"], limit=20,
            user_agent="Molecule parity test", email="test@example.invalid")
        if osm else Photon(base_url=url, language="en", country_codes=["EE"], limit=20)
    )
    observed = {
        "forward": await native.geocode("Town Hall"),
        "reverse": await native.reverse_geocode(-0.0, 180.0),
        "suggestions": await native.autocomplete("Town", options),
        "defaults": await native.autocomplete("Town"),
    }
    assert native.distance({"lat": 0, "lng": 0}, _POINT, "mi") == pytest.approx(
        expected.pop("distance")
    )
    assert observed == expected
    assert geo_stub.state["requests"] == requests


async def test_google_and_mapbox_vendor_contracts(geo_stub):
    endpoint, credential, state = geo_stub.endpoint, geo_stub.credential, geo_stub.state
    for client in (
        GoogleGeolocation(
            base_url=endpoint, api_key=credential, language="en", region="ee"
        ),
        MapboxGeolocation(
            base_url=endpoint, access_token=credential, language="en", country="ee"
        ),
    ):
        response = await client.geocode("Tallinn")
        assert response[0]["formattedAddress"] == "Tallinn, Estonia"
        assert response[0]["components"]["countryCode"] == "EE"
        assert (await client.reverse_geocode(**_POINT))[0] == response[0]
        matches = await client.autocomplete(
            "Tal",
            {
                "countries": ["EE"],
                "location": _POINT,
                "language": "et",
                "limit": 1,
                "sessionToken": "parity-session",
            },
        )
        assert len(matches) == 1
        assert matches[0]["mainText"] == "Tallinn"
    assert state["requests"][2][1]["components"] == ["country:EE"]
    assert state["requests"][5][1]["session_token"] == ["parity-session"]
    assert all(verified for _, _, verified in state["requests"])

    google = GoogleGeolocation(base_url=endpoint, api_key=credential)
    assert (await google.get_timezone(**_POINT))["rawOffset"] == 7200
    state["google_status"] = "REQUEST_DENIED"
    with pytest.raises(VendorError) as denied:
        await google.geocode("Tallinn")
    assert denied.value.vendor_code == "REQUEST_DENIED" and credential not in str(
        denied.value
    )
    state["status"] = 429
    with pytest.raises(VendorError) as busy:
        await MapboxGeolocation(base_url=endpoint, access_token=credential).geocode(
            "Tallinn"
        )
    assert busy.value.retry_after_seconds == 3 and credential not in str(busy.value)


async def test_mapbox_matches_the_original_provider_wire_contract(geo_stub):
    state = geo_stub.state
    state["mapbox_empty_address"] = True
    provider = MapboxGeolocation(
        base_url=geo_stub.endpoint,
        access_token=geo_stub.credential,
        language="en",
        country="ee",
    )
    options = {
        "language": "",
        "location": {"lat": 59.0, "lng": 24.0},
        "countries": ["EE"],
        "limit": 15,
        "sessionToken": "common-fixture-session",
    }
    native = {
        "forward": await provider.geocode("Tallinn"),
        "reverse": await provider.reverse_geocode(59.0, 24.0),
        "suggestions": await provider.autocomplete("Tal", options),
    }
    assert native["forward"][0]["formattedAddress"] == ""
    assert state["requests"][1][1]["latitude"] == ["59"]
    suggestions_query = state["requests"][2][1]
    assert "language" not in suggestions_query
    assert suggestions_query["proximity"] == ["24,59"]
    assert suggestions_query["limit"] == ["10"]
    original = await _original_geolocation(
        "mapbox",
        """
          import {readFileSync} from 'node:fs';
          const {createProvider} = await import(process.argv[1]);
          const {config, options} = JSON.parse(readFileSync(0, 'utf8'));
          const provider = createProvider(config);
          process.stdout.write(JSON.stringify({
            forward: await provider.geocode('Tallinn'),
            reverse: await provider.reverseGeocode(59, 24),
            suggestions: await provider.autocomplete('Tal', options),
          }));
        """,
        {
            "config": {
                "baseUrl": geo_stub.endpoint,
                "accessToken": geo_stub.credential,
                "language": "en",
                "country": "ee",
            },
            "options": options,
        },
    )
    if original is not None:
        assert original == native
        assert state["requests"][:3] == state["requests"][3:]
    assert all(verified for _, _, verified in state["requests"])


async def test_google_maps_matches_the_original_provider_wire_contract(
    geo_stub, monkeypatch
):
    timestamp = 1_700_000_000
    monkeypatch.setattr(google_geolocation, "time", lambda: timestamp)
    state = geo_stub.state
    state["google_empty_city"] = True
    provider = GoogleGeolocation(
        base_url=geo_stub.endpoint,
        api_key=geo_stub.credential,
        language="en",
        region="ee",
    )
    options = {
        "location": {"lat": 59.0, "lng": 24.0},
        "language": "et",
        "countries": ["EE", "FI"],
        "limit": 1,
        "radius": 150.0,
        "sessionToken": "common-fixture-session",
    }
    native = {
        "forward": await provider.geocode("Tallinn"),
        "reverse": await provider.reverse_geocode(59.0, 24.0),
        "suggestions": await provider.autocomplete("Tal", options),
        "timezone": await provider.get_timezone(59.0, 24.0),
    }
    assert native["forward"][0]["components"]["city"] == ""
    assert state["requests"][1][1]["latlng"] == ["59,24"]
    assert state["requests"][2][1]["radius"] == ["150"]
    assert state["requests"][3][1]["timestamp"] == [str(timestamp)]
    original = await _original_geolocation(
        "google",
        """
          import {readFileSync} from 'node:fs';
          const {createProvider} = await import(process.argv[1]);
          const {config, options, timestamp} = JSON.parse(readFileSync(0, 'utf8'));
          Date.now = () => timestamp * 1000;
          const provider = createProvider(config);
          process.stdout.write(JSON.stringify({
            forward: await provider.geocode('Tallinn'),
            reverse: await provider.reverseGeocode(59, 24),
            suggestions: await provider.autocomplete('Tal', options),
            timezone: await provider.getTimezone(59, 24),
          }));
        """,
        {
            "config": {
                "baseUrl": geo_stub.endpoint,
                "apiKey": geo_stub.credential,
                "language": "en",
                "region": "ee",
            },
            "options": options,
            "timestamp": timestamp,
        },
    )
    if original is not None:
        assert original == native
        assert state["requests"][:4] == state["requests"][4:]
    assert all(verified for _, _, verified in state["requests"])


async def test_molecule_geolocation_request_refusals_and_cleartext_rules(geo_stub):
    endpoint, credential, state = geo_stub.endpoint, geo_stub.credential, geo_stub.state
    hosted = MoleculeGeolocation(
        services_url=f"{endpoint}/services", api_key=credential
    )
    assert await hosted.geocode("Tallinn") == [_RESULT]
    assert await hosted.reverse_geocode(**_POINT) == [_RESULT]
    assert state["requests"] == [
        ("/services/geocoding/geocode", {"address": "Tallinn"}, True),
        ("/services/geocoding/reverse", _POINT, True),
    ]
    invalid_cases = []
    for address, status in (("\ufeff\u00a0", 400), ("🌎" * 150 + "x", 413)):
        with pytest.raises(MoleculeServiceError) as invalid:
            await hosted.geocode(address)
        assert invalid.value.status == status
        invalid_cases.append([status, invalid.value.error_key, str(invalid.value)])
    with pytest.raises(MoleculeServiceError) as invalid_coordinate:
        await hosted.reverse_geocode(91, 24)
    assert invalid_coordinate.value.error_key == "hostedServices.error.invalidInput"
    invalid_cases.append(
        [
            invalid_coordinate.value.status,
            invalid_coordinate.value.error_key,
            str(invalid_coordinate.value),
        ]
    )

    destination = {"lat": 56.9496, "lng": 24.1052}
    observed = await _original_geolocation(
        "molecule",
        r"""
          import {readFileSync} from 'node:fs';
          const {createProvider, GEOCODING_SERVICE_LIMITS} = await import(process.argv[1]);
          const {apiKey, servicesUrl, point, destination} = JSON.parse(readFileSync(0, 'utf8'));
          const provider = createProvider({apiKey, servicesUrl});
          const geocode = await provider.geocode('Tallinn');
          const reverse = await provider.reverseGeocode(point.lat, point.lng);
          const failures = [];
          for (const run of [
            () => provider.geocode('\ufeff\u00a0'),
            () => provider.geocode('🌎'.repeat(150) + 'x'),
            () => provider.reverseGeocode(91, 24),
          ]) {
            try { await run(); } catch (error) {
              failures.push([error.status, error.errorKey, error.message]);
            }
          }
          process.stdout.write(JSON.stringify({
            geocode, reverse, failures,
            name: provider.name,
            limits: GEOCODING_SERVICE_LIMITS,
            miles: provider.distance(point, destination, 'mi'),
          }));
        """,
        {
            "apiKey": credential,
            "servicesUrl": f"{endpoint}/services",
            "point": _POINT,
            "destination": destination,
        },
    )
    if observed is not None:
        assert observed.pop("miles") == pytest.approx(
            hosted.distance(_POINT, destination, "mi"), rel=1e-9
        )
        assert observed == {
            "geocode": [_RESULT],
            "reverse": [_RESULT],
            "failures": invalid_cases,
            "name": hosted.name,
            "limits": {"maxAddressChars": 300, "maxLat": 90, "maxLng": 180},
        }
        assert state["requests"][:2] == state["requests"][2:]

    state["status"] = 402
    with pytest.raises(MoleculeServiceError) as exhausted:
        await hosted.geocode("Tallinn")
    assert (
        exhausted.value.status == 402
        and exhausted.value.error_key == "broker.error.budgetExceeded"
    )
    if credential in str(exhausted.value):
        raise AssertionError("A project credential appeared in the geocoding refusal")
    for url in ("http://8.8.8.8", "http://127.example.test"):
        with pytest.raises(ValueError, match="HTTPS"):
            MoleculeGeolocation(services_url=url, api_key=credential)


@pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_GEOCODING_LIVE") != "1",
    reason="Enable public geocoding verification",
)
@pytest.mark.parametrize("provider_type", [Nominatim, Photon])
async def test_openstreetmap_live(provider_type):
    provider = provider_type.from_environment()
    for lookup in (
        lambda: provider.geocode("Tallinn, Estonia"),
        lambda: provider.reverse_geocode(**_POINT),
    ):
        for attempt in range(3):
            try:
                assert await lookup()
                break
            except VendorError as error:
                if error.status not in {502, 503, 504} or attempt == 2:
                    raise
                await asyncio.sleep(2**attempt)


@pytest.mark.parametrize(
    ("key", "provider_type"),
    [
        ("GOOGLE_MAPS_API_KEY", GoogleGeolocation),
        ("MAPBOX_ACCESS_TOKEN", MapboxGeolocation),
        ("MOLECULE_API_KEY", MoleculeGeolocation),
    ],
)
async def test_credentialed_geolocation_live(key, provider_type):
    if not os.getenv(key):
        pytest.skip(f"{key} is required for live geocoding verification")
    provider = (
        provider_type()
        if provider_type is MoleculeGeolocation
        else provider_type.from_environment()
    )
    assert await provider.geocode("Tallinn, Estonia")
