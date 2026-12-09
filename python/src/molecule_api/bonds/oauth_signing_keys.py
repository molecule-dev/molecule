"""Fetch, cache, and select trusted RSA keys for OAuth ID tokens."""

import asyncio
from math import isfinite
from time import monotonic

import httpx
import jwt

from molecule_api.bonds.oauth_http import oauth_data
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.oauth import OAuthTransportError


class OAuthSigningKeys:
    def __init__(self, url: str, *, ttl: float = 3600, timeout: float = 5) -> None:
        self._url = url
        self._ttl = ttl
        self._http = PrivateEndpoint(timeout)
        self._refresh_lock = asyncio.Lock()
        self._expires = 0.0
        self._next_rotation_check = 0.0
        self._keys: dict[str, dict[str, object]] = {}

    async def _refresh(self) -> None:
        try:
            reply = await self._http.get(self._url, {"Accept": "application/json"})
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise OAuthTransportError(
                f"OAuth signing key lookup failed ({type(error).__name__})."
            ) from None
        if not reply.is_success:
            raise OAuthTransportError(
                f"OAuth signing key lookup returned HTTP {reply.status_code}."
            )
        payload = oauth_data(reply, "signing key lookup")
        if not isinstance(payload, dict) or not isinstance(
            entries := payload.get("keys"), list
        ):
            raise OAuthTransportError(
                "OAuth signing key response has an invalid shape."
            )
        keys = {}
        for entry in entries:
            if (
                isinstance(entry, dict)
                and isinstance(key_id := entry.get("kid"), str)
                and key_id
            ):
                if key_id in keys:
                    raise OAuthTransportError(
                        "OAuth signing key response has duplicate key IDs."
                    )
                keys[key_id] = entry
        self._keys = keys
        self._expires = monotonic() + self._ttl

    async def _get(self, key_id: str) -> tuple[jwt.PyJWK, str | None]:
        async with self._refresh_lock:
            now = monotonic()
            if now >= self._expires:
                await self._refresh()
            elif key_id not in self._keys and now >= self._next_rotation_check:
                self._next_rotation_check = now + 30
                await self._refresh()
            key = self._keys.get(key_id)
        if (
            key is None
            or key.get("kty") != "RSA"
            or key.get("alg", "RS256") != "RS256"
            or key.get("use", "sig") != "sig"
            or (
                "key_ops" in key
                and (
                    not isinstance(key["key_ops"], list)
                    or "verify" not in key["key_ops"]
                )
            )
        ):
            raise OAuthTransportError("The ID token has no matching RSA signing key.")
        try:
            signing_key = jwt.PyJWK.from_dict(key, algorithm="RS256")
            if signing_key.key.key_size < 2048:
                raise ValueError("RSA signing key is too short.")
            issuer = key.get("issuer")
            if issuer is not None and not isinstance(issuer, str):
                raise ValueError("RSA signing key issuer is invalid.")
            return signing_key, issuer
        except (jwt.PyJWTError, ValueError, TypeError):
            raise OAuthTransportError("The OAuth RSA signing key is invalid.") from None

    async def verify(
        self,
        token: str,
        audience: str,
        *,
        issuer: str | None = None,
        strict_audience: bool = False,
    ) -> tuple[dict[str, object], str | None]:
        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError:
            raise OAuthTransportError("OAuth ID token header is invalid.") from None
        kid = header.get("kid")
        if (
            header.get("alg") != "RS256"
            or not isinstance(kid, str)
            or not 0 < len(kid) <= 256
        ):
            raise OAuthTransportError("OAuth ID token signing metadata is invalid.")
        key, key_issuer = await self._get(kid)
        try:
            claims = jwt.decode(
                token,
                key.key,
                algorithms=["RS256"],
                audience=audience,
                issuer=issuer,
                options={
                    "require": ["iss", "aud", "sub", "exp", "iat"],
                    "strict_aud": strict_audience,
                    "verify_iss": issuer is not None,
                },
            )
        except (jwt.PyJWTError, OverflowError, TypeError, ValueError):
            raise OAuthTransportError(
                "OAuth ID token signature or claims are invalid."
            ) from None
        times = [claims[field] for field in ("exp", "iat", "nbf") if field in claims]
        if (
            not isinstance(claims["sub"], str)
            or not claims["sub"].strip()
            or any(
                type(value) not in {int, float} or not isfinite(value)
                for value in times
            )
        ):
            raise OAuthTransportError("OAuth ID token identity claims are invalid.")
        return claims, key_issuer

    async def close(self) -> None:
        await self._http.close()
