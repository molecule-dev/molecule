"""Portable HS256 session credentials compatible with the Web Crypto JWT bond."""

import os
from collections.abc import Mapping

import jwt

from molecule_api.bonds.credentials import JwtSessionTokens
from molecule_api.jwt import DEFAULT_EXPIRES, JwtDecodeOptions, JwtPayload
from molecule_api.secrets import SecretDefinition
from molecule_api.security import web_utf8


class WebCryptoJwt(JwtSessionTokens):
    """Sign and verify portable sessions with one randomly generated HMAC secret."""

    secret_definitions = (
        SecretDefinition(
            "JWT_HMAC_SECRET", "Persistent HS256 signing secret of at least 32 bytes."
        ),
    )

    def __init__(
        self, secret: str | None = None, *, expires_in_seconds: int = DEFAULT_EXPIRES
    ) -> None:
        secret = os.getenv("JWT_HMAC_SECRET", "") if secret is None else secret
        material = web_utf8(secret)
        if len(material) < 32:
            raise ValueError("JWT signing requires a secret of at least 32 bytes.")
        if (
            type(expires_in_seconds) is not int
            or not 0 < expires_in_seconds <= 2**53 - 1
        ):
            raise ValueError("JWT lifetime must be a positive integer in seconds.")
        super().__init__(material, material, "HS256")
        self._expires_in_seconds = expires_in_seconds

    async def sign_async(self, payload: JwtPayload) -> str:
        return self.sign(payload, self._expires_in_seconds)

    def _verified_claims(self, token: str) -> Mapping[str, object]:
        header = jwt.get_unverified_header(token)
        typ = header.get("typ")
        if not isinstance(typ, str) or typ.lower() not in {"jwt", "application/jwt"}:
            raise jwt.InvalidTokenError("The JWT type must be JWT.")
        claims = jwt.decode(
            token,
            self._verification_key,
            algorithms=["HS256"],
            options={
                "require": ["iat", "exp"],
                "verify_aud": False,
                "verify_iat": False,
            },
        )
        if any(
            type(claims[field]) not in (int, float)
            for field in ("exp", "nbf")
            if field in claims
        ):
            raise jwt.InvalidTokenError(
                "JWT expiration and not-before claims must be numeric."
            )
        return claims

    async def verify_async(self, token: str) -> JwtPayload:
        return self._verified_claims(token)

    def verify(self, token: str) -> Mapping[str, object] | None:
        try:
            return self._verified_claims(token)
        except jwt.InvalidTokenError:
            return None

    def decode(
        self, token: str, options: JwtDecodeOptions | None = None
    ) -> JwtPayload | None:
        claims = super().decode(token, options)
        return claims if isinstance(claims, Mapping) else None
