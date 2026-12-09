"""Compare shipping bond operations against local vendor HTTP contracts."""

import json
import secrets
from base64 import b64encode
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.shipping_easypost import EasyPost
from molecule_api.bonds.shipping_shippo import Shippo
from molecule_api.shipping import Shipping

_ADDRESS = {
    "street1": "1 Test",
    "city": "Tallinn",
    "postalCode": "10411",
    "country": "EE",
}
_PARCEL = {
    "length": 25.4,
    "width": 12.7,
    "height": 2.54,
    "weight": 1,
    "distanceUnit": "cm",
    "massUnit": "kg",
}
_EASY_RATE = {
    "id": "rate_1",
    "carrier": "USPS",
    "service": "Priority",
    "rate": "6.55",
    "currency": "USD",
    "est_delivery_days": 2,
    "delivery_date": "2027-01-05",
}
_SHIPPO_RATE = {
    "object_id": "rate_2",
    "provider": "UPS",
    "servicelevel": {"token": "priority"},
    "amount": "8.00",
    "currency": "USD",
    "estimated_days": 3,
}


@pytest.fixture
def shipping_api():
    token = secrets.token_urlsafe(20)
    received = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _handle(self):
            count = int(self.headers.get("Content-Length", "0"))
            raw = json.loads(self.rfile.read(count)) if count else None
            received.append((self.command, self.path, raw))
            expected = (
                "Basic " + b64encode((token + ":").encode()).decode("ascii")
                if self.path.startswith("/v2/")
                else "ShippoToken " + token
            )
            status, payload = (
                self._reply(raw)
                if self.headers.get("Authorization") == expected
                else (401, {"error": "Authentication failed"})
            )
            body = json.dumps(payload).encode() if payload is not None else b""
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _reply(self, raw):
            if self.path == "/v2/shipments":
                return 201, {"id": "shp_1", "rates": [_EASY_RATE]}
            if self.path == "/v2/shipments/shp_1/buy":
                return 200, {
                    "id": "shp_1",
                    "tracking_code": "TRACK1",
                    "postage_label": {"label_url": "https://example.org/label.pdf"},
                    "selected_rate": {**_EASY_RATE, "rate": "6.25"},
                }
            if self.path == "/v2/shipments/shp_1/refund":
                return 204, None
            if self.path == "/v2/trackers":
                return 200, {
                    "carrier": "USPS",
                    "tracking_code": "TRACK1",
                    "status": "OUT_FOR_DELIVERY",
                    "est_delivery_date": "2027-01-05T12:30:00+02:00",
                    "tracking_details": [
                        {"status": "pre_transit"},
                        {
                            "status": "in_transit",
                            "datetime": "2027-01-04T09:00:00Z",
                            "message": "Accepted",
                            "tracking_location": {
                                "city": "Boston",
                                "state": "MA",
                                "country": "US",
                            },
                        },
                    ],
                }
            if self.path == "/shipments/":
                return 201, {"object_id": "shipment_2", "rates": [_SHIPPO_RATE]}
            if self.path == "/transactions/":
                if raw["rate"] == "refused":
                    return 201, {"status": "ERROR", "messages": [{"text": token}]}
                return 201, {
                    "object_id": "transaction_2",
                    "status": "SUCCESS",
                    "tracking_number": "A/B",
                    "label_url": "https://example.org/second.pdf",
                }
            if self.path == "/refunds/":
                return 200, {"object_id": "refund_2", "status": "QUEUED"}
            if self.path == "/tracks/ups/A%2FB":
                return 200, {
                    "carrier": "UPS",
                    "tracking_number": "A/B",
                    "tracking_status": {"status": "RETURNED"},
                    "eta": "2027-01-06",
                    "tracking_history": [
                        {
                            "status": "TRANSIT",
                            "status_date": "2027-01-03T09:00:00Z",
                            "status_details": "Transport",
                            "location": {"city": "Tartu", "country": "EE"},
                        },
                        {"status": "unknown-vendor-state"},
                    ],
                }
            return 400, {"error": token}

        do_GET = do_POST = _handle

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", token, received
        finally:
            server.shutdown()
            thread.join()


async def test_shipping_dispatch_easypost_wire_and_swap_to_shippo(
    shipping_api, monkeypatch
):
    origin, token, received = shipping_api
    monkeypatch.setenv("EASYPOST_API_KEY", token)
    monkeypatch.setenv("EASYPOST_API_URL", origin + "/v2")
    monkeypatch.setenv("SHIPPO_API_KEY", token)
    monkeypatch.setenv("SHIPPO_API_URL", origin)
    shipping = Shipping(BondRegistry())
    assert not shipping.has_provider()
    shipping.set_provider(EasyPost.from_environment())
    assert shipping.has_provider()
    assert "amazon_mws" in await shipping.list_supported_carriers()
    sample = {"from": _ADDRESS, "to": _ADDRESS, "parcels": [_PARCEL]}
    with pytest.raises(ValueError, match="single parcel"):
        await shipping.create_shipment({**sample, "parcels": [_PARCEL, _PARCEL]})
    assert received == []
    quote = await shipping.create_shipment(sample)
    assert quote["shipmentId"] == "shp_1"
    rate = quote["rates"][0]
    assert rate == {
        "carrier": "usps",
        "service": "Priority",
        "rateId": "rate_1",
        "amount": {"amount": "6.55", "currency": "USD"},
        "deliveryEstimate": {
            "businessDays": 2,
            "latest": datetime(2027, 1, 5, tzinfo=UTC),
        },
    }
    assert received[-1] == (
        "POST",
        "/v2/shipments",
        {
            "shipment": {
                "to_address": {
                    "street1": "1 Test",
                    "city": "Tallinn",
                    "zip": "10411",
                    "country": "EE",
                },
                "from_address": {
                    "street1": "1 Test",
                    "city": "Tallinn",
                    "zip": "10411",
                    "country": "EE",
                },
                "parcel": {"length": 10, "width": 5, "height": 1, "weight": 35.274},
            }
        },
    )
    assert await shipping.get_rates(
        {**sample, "parcels": [{"length": 10, "width": 5, "height": 1, "weight": 2}]}
    ) == [rate]
    assert received[-1][2]["shipment"]["parcel"]["weight"] == 32
    label = await shipping.create_label(quote["shipmentId"], rate)
    assert received[-1] == (
        "POST",
        "/v2/shipments/shp_1/buy",
        {"rate": {"id": "rate_1"}},
    )
    assert label["amount"]["amount"] == "6.25" and label["trackingNumber"] == "TRACK1"
    await shipping.void_label(label["id"])
    assert received[-1] == ("POST", "/v2/shipments/shp_1/refund", None)
    tracking = await shipping.track_package("usps", label["trackingNumber"])
    assert received[-1] == (
        "POST",
        "/v2/trackers",
        {"tracker": {"carrier": "usps", "tracking_code": "TRACK1"}},
    )
    assert tracking["status"] == "out_for_delivery"
    assert tracking["events"][0]["timestamp"] == datetime.fromtimestamp(0, UTC)
    assert tracking["events"][1]["location"] == "Boston, MA, US"
    assert tracking["estimatedDelivery"]["latest"] == datetime(
        2027, 1, 5, 10, 30, tzinfo=UTC
    )

    shipping.set_provider(Shippo.from_environment())
    assert "purolator" in await shipping.list_supported_carriers()
    quote = await shipping.create_shipment(
        {
            **sample,
            "parcels": [
                _PARCEL,
                {"length": 10.0, "width": 5, "height": 1, "weight": 2},
            ],
        }
    )
    request = received[-1][2]
    assert request["async"] is False and request["parcels"] == [
        {
            "distance_unit": "cm",
            "mass_unit": "kg",
            "length": "25.4",
            "width": "12.7",
            "height": "2.54",
            "weight": "1",
        },
        {
            "distance_unit": "in",
            "mass_unit": "lb",
            "length": "10",
            "width": "5",
            "height": "1",
            "weight": "2",
        },
    ]
    rate = quote["rates"][0]
    assert quote["shipmentId"] == "shipment_2" and rate["deliveryEstimate"] == {
        "businessDays": 3
    }
    label = await shipping.create_label(quote["shipmentId"], rate)
    assert label["carrier"] == "ups" and label["service"] == "priority"
    assert received[-1] == (
        "POST",
        "/transactions/",
        {"rate": "rate_2", "label_file_type": "PDF", "async": False},
    )
    await shipping.void_label(label["id"])
    assert received[-1] == (
        "POST",
        "/refunds/",
        {"transaction": "transaction_2", "async": False},
    )
    tracking = await shipping.track_package("UPS", label["trackingNumber"])
    assert received[-1][:2] == ("GET", "/tracks/ups/A%2FB")
    assert tracking["status"] == "return_to_sender"
    assert [event["status"] for event in tracking["events"]] == [
        "in_transit",
        "unknown",
    ]
    assert tracking["events"][0]["location"] == "Tartu, EE"
    assert tracking["estimatedDelivery"]["latest"] == datetime(2027, 1, 6, tzinfo=UTC)

    with pytest.raises(VendorError) as refused:
        await shipping.create_label(quote["shipmentId"], {**rate, "rateId": "refused"})
    assert token not in str(refused.value)
    with pytest.raises(VendorError) as upstream:
        await shipping.track_package("ups", "missing")
    assert upstream.value.status == 400 and token not in str(upstream.value)


async def test_shipping_missing_credentials_are_lazy(monkeypatch):
    monkeypatch.delenv("SHIPPO_API_KEY", raising=False)
    shippo = Shippo()
    assert "usps" in await shippo.list_supported_carriers()
    with pytest.raises(ValueError, match="SHIPPO_API_KEY"):
        await shippo.track_package("usps", "fixture")
    with pytest.raises(ValueError, match="HTTPS"):
        EasyPost(api_url="http://example.org")
