"""Shared helpers for Meta Graph API messaging bonds."""

import hmac
from collections.abc import Mapping

from molecule_api.bonds.channel_http import header_value, record

GRAPH_ENDPOINT = "https://graph.facebook.com"
GRAPH_VERSION = "v22.0"


def verify_meta_signature(
    secret: str | None, headers: Mapping[str, str], body: str | bytes
) -> bool:
    signature = header_value(headers, "x-hub-signature-256")
    if (
        not secret
        or not signature
        or not signature.startswith("sha256=")
        or len(signature) != 71
    ):
        return False
    raw = body.encode() if isinstance(body, str) else body
    expected = hmac.new(secret.encode(), raw, "sha256").hexdigest().encode()
    return hmac.compare_digest(expected, signature[7:].lower().encode())


def first_record(value: object) -> dict:
    return record(value[0]) if isinstance(value, list) and value else {}
