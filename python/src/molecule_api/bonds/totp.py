"""RFC 6238 enrollment and replay-aware verification using PyOTP."""

import base64
import binascii
import hmac
import math
import re
from collections.abc import Callable
from time import time
from urllib.parse import quote

import pyotp
from qrcode.constants import ERROR_CORRECT_M
from qrcode.main import QRCode

from molecule_api.qr_code import QrMatrix, render_png
from molecule_api.two_factor import TwoFactorResult

_ENCODE_URI_SAFE = "~!*'()"
_TOKEN_WHITESPACE = re.compile(
    r"[\t\n\f\r\v \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"
)


class Totp:
    """Generate local QR images and verify time windows without logging credentials."""

    def __init__(self, *, clock: Callable[[], float] = time) -> None:
        self._clock = clock

    def generate_secret(self) -> str:
        """Generate an authenticator-compatible random Base32 secret."""
        return pyotp.random_base32()

    async def get_urls(
        self, username: str, service: str, secret: str
    ) -> dict[str, str]:
        """Return the enrollment URI and an inline QR image generated locally."""
        label = f"{service}:{username}" if service else username
        path = quote(label, safe=f"{_ENCODE_URI_SAFE}:")
        key_url = f"otpauth://totp/{path}?secret={quote(secret, safe=_ENCODE_URI_SAFE)}"
        if service:
            key_url += f"&issuer={quote(service, safe=_ENCODE_URI_SAFE)}"
        qr = QRCode(error_correction=ERROR_CORRECT_M, border=0)
        qr.add_data(key_url)
        qr.make(fit=True)
        matrix = QrMatrix(tuple(map(bytes, qr.modules)), 4)
        image = render_png(
            matrix,
            {
                "size": (matrix.module_count + 8) * 4,
                "fgColor": "#000",
                "bgColor": "#fff",
            },
        )
        return {
            "keyUrl": key_url,
            "QRImageUrl": "data:image/png;base64,"
            + base64.b64encode(image).decode("ascii"),
        }

    async def verify(
        self,
        secret: str,
        token: str,
        *,
        after_time_step: int | None = None,
        epoch_tolerance: tuple[int, int] = (60, 30),
    ) -> TwoFactorResult:
        """Verify a six-digit code and reject previously consumed counters."""
        normalized = _TOKEN_WHITESPACE.sub("", token)
        if not re.fullmatch(r"[0-9]{6}", normalized):
            return TwoFactorResult(False, reason="format")
        try:
            decoded = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
            canonical = base64.b32encode(decoded).decode("ascii").rstrip("=")
            if not 16 <= len(decoded) <= 64 or canonical != secret.rstrip("=").upper():
                raise ValueError("Noncanonical or unsupported Base32 key")
        except (TypeError, ValueError, binascii.Error):
            raise ValueError(
                "Stored two-factor secret is invalid; re-run setup"
            ) from None
        past, future = epoch_tolerance
        if min(past, future) < 0 or max(past, future) > 3600:
            raise ValueError("Invalid TOTP acceptance window")
        now = int(self._clock())
        first, last = (
            max(0, math.floor((now - past) / 30)),
            math.floor((now + future) / 30),
        )
        cursor = None
        if type(after_time_step) is int and after_time_step >= 0:
            cursor = after_time_step
        elif (
            isinstance(after_time_step, float)
            and after_time_step.is_integer()
            and after_time_step >= 0
        ):
            cursor = int(after_time_step)
        otp = pyotp.TOTP(canonical)
        replayed = False
        for step in range(first, last + 1):
            if hmac.compare_digest(otp.generate_otp(step), normalized):
                if cursor is None or step > cursor:
                    return TwoFactorResult(True, time_step=step)
                replayed = True
        return TwoFactorResult(False, reason="replay" if replayed else None)
