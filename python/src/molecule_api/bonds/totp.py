"""RFC 6238 enrollment and replay-aware verification using PyOTP."""

import base64
import binascii
import hmac
import re
from collections.abc import Callable
from time import time

import pyotp
from qrcode.image.svg import SvgPathImage
from qrcode.main import QRCode

from molecule_api.two_factor import TwoFactorResult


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
        key_url = pyotp.TOTP(secret).provisioning_uri(
            name=username, issuer_name=service
        )
        qr = QRCode(image_factory=SvgPathImage)
        qr.add_data(key_url)
        svg = qr.make_image().to_string()
        return {
            "keyUrl": key_url,
            "QRImageUrl": "data:image/svg+xml;base64," + base64.b64encode(svg).decode(),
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
        normalized = re.sub(r"\s+", "", token)
        if not re.fullmatch(r"[0-9]{6}", normalized):
            return TwoFactorResult(False, reason="format")
        try:
            if not secret or not base64.b32decode(
                secret + "=" * (-len(secret) % 8), casefold=True
            ):
                raise ValueError("Stored two-factor secret is empty")
        except (ValueError, binascii.Error):
            raise ValueError("Stored two-factor secret is invalid") from None
        past, future = epoch_tolerance
        if min(past, future) < 0 or max(past, future) > 3600:
            raise ValueError("Invalid TOTP acceptance window")
        now = int(self._clock())
        first, last = max(0, (now - past) // 30), (now + future) // 30
        if after_time_step is not None and after_time_step >= last:
            return TwoFactorResult(False, reason="replay")
        otp = pyotp.TOTP(secret)
        for step in range(last, first - 1, -1):
            if hmac.compare_digest(otp.generate_otp(step), normalized):
                if after_time_step is not None and step <= after_time_step:
                    return TwoFactorResult(False, reason="replay")
                return TwoFactorResult(True, time_step=step)
        return TwoFactorResult(False)
