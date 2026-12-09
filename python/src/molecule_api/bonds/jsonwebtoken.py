"""JWT interoperability with the public jsonwebtoken bond's signing policies."""

import json
import math
import re
import time
from collections.abc import Sequence
from typing import Any, TypeGuard

import jwt
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from jwt.exceptions import InvalidSubjectError

from molecule_api.jwt import (
    ALGORITHMS,
    JwtDecodeOptions,
    JwtKey,
    JwtPayload,
    JwtSignOptions,
    JwtVerifyOptions,
)

_DURATION = re.compile(r"(-?(?:\d+\.?\d*|\.\d+))\s*([a-z]+)?", re.IGNORECASE | re.ASCII)
_UNITS = {
    "ms": 0.001,
    "msec": 0.001,
    "millisecond": 0.001,
    "s": 1,
    "sec": 1,
    "second": 1,
    "m": 60,
    "min": 60,
    "minute": 60,
    "h": 3600,
    "hr": 3600,
    "hour": 3600,
    "d": 86_400,
    "day": 86_400,
    "w": 604_800,
    "week": 604_800,
    "y": 31_557_600,
    "yr": 31_557_600,
    "year": 31_557_600,
}
_EC_CURVES = {"ES256": "secp256r1", "ES384": "secp384r1", "ES512": "secp521r1"}


def _finite_number(value: object) -> TypeGuard[int | float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _duration(value: float | str) -> float:
    if _finite_number(value):
        return float(value)
    if isinstance(value, str) and len(value) <= 100:
        match = _DURATION.fullmatch(value.strip())
        if match:
            unit = (match[2] or "ms").lower()
            rate = _UNITS.get(unit, _UNITS.get(unit.rstrip("s")))
            if rate is not None:
                return math.floor(float(match[1]) * rate)
    raise ValueError("JWT durations must use seconds or a supported unit")


def prepare_jwt_key(value: JwtKey | None, algorithm: str, *, signing: bool) -> Any:
    if not value:
        raise ValueError(
            "A JWT signing key is required"
            if signing
            else "A JWT verification key is required"
        )
    try:
        prepared = jwt.get_algorithm_by_name(algorithm).prepare_key(value)
    except jwt.InvalidKeyError:
        raise ValueError("The JWT key does not match its algorithm or curve") from None
    if algorithm.startswith(("RS", "PS")):
        if not isinstance(prepared, (rsa.RSAPublicKey, rsa.RSAPrivateKey)):
            raise ValueError("The JWT algorithm requires an RSA key")
        if signing and (
            not isinstance(prepared, rsa.RSAPrivateKey) or prepared.key_size < 2048
        ):
            raise ValueError(
                "JWT signing requires an RSA private key of at least 2048 bits"
            )
    if algorithm.startswith("ES") and (
        not isinstance(
            prepared, (ec.EllipticCurvePrivateKey, ec.EllipticCurvePublicKey)
        )
        or (signing and not isinstance(prepared, ec.EllipticCurvePrivateKey))
        or prepared.curve.name != _EC_CURVES[algorithm]
    ):
        raise ValueError("The JWT key curve must match its algorithm")
    if not signing and isinstance(
        prepared, (rsa.RSAPrivateKey, ec.EllipticCurvePrivateKey)
    ):
        return prepared.public_key()
    return prepared


def _claim_sequence(
    value: str | Sequence[str] | None, name: str
) -> str | tuple[str, ...] | None:
    if value is None:
        return None
    if isinstance(value, str) and value.strip():
        return value
    if (
        isinstance(value, (list, tuple))
        and value
        and all(isinstance(item, str) and item.strip() for item in value)
    ):
        return tuple(value)
    raise TypeError(f"JWT {name} must be a nonempty string or sequence of strings")


def _claims_payload(raw: bytes, *, json_only: bool = False) -> JwtPayload | str:
    text = raw.decode("utf-8")
    try:
        item = json.loads(text)
    except ValueError:
        if json_only:
            raise jwt.DecodeError("The JWT payload is not valid JSON") from None
        return text
    return item if isinstance(item, dict) else text


class JsonWebTokens:
    """Use PyJWT's JWS primitives with the public token and claims contract."""

    def sign_jwt(
        self,
        payload: JwtPayload,
        options: JwtSignOptions,
        private_key: JwtKey | None = None,
    ) -> str:
        header = dict(options.header or {})
        algorithm = (
            options.algorithm
            if options.algorithm is not None
            else header.get("alg", "HS256")
        )
        if not isinstance(algorithm, str) or algorithm not in ALGORITHMS:
            raise ValueError("JWT signing requires a supported algorithm")
        if "__proto__" in header or header.get("alg", algorithm) != algorithm:
            raise ValueError("Invalid JWT signing header")
        key = prepare_jwt_key(private_key, algorithm, signing=True)
        claims = dict(payload)
        issued = claims.get("iat", 0)
        if not _finite_number(issued):
            raise ValueError("The JWT issued-at claim must be numeric")
        timestamp = issued or int(time.time())
        claims["iat"] = timestamp
        for name, interval in (
            ("exp", options.expires_in),
            ("nbf", options.not_before),
        ):
            if interval is not None:
                if name in claims:
                    raise ValueError(f"The JWT {name} claim was supplied twice")
                claims[name] = timestamp + _duration(interval)
        for name, value in (
            ("iss", options.issuer),
            ("sub", options.subject),
            ("jti", options.jwtid),
        ):
            if value is not None:
                if not isinstance(value, str):
                    raise TypeError(f"JWT {name} must be a string")
                if name in claims:
                    raise ValueError(f"The JWT {name} claim was supplied twice")
                claims[name] = value
        if options.audience is not None:
            if "aud" in claims:
                raise ValueError("The JWT aud claim was supplied twice")
            claims["aud"] = _claim_sequence(options.audience, "audience")
        for name in ("exp", "nbf"):
            if name in claims and not _finite_number(claims[name]):
                raise ValueError(f"The JWT {name} claim must be numeric")
        if options.keyid is not None:
            header.setdefault("kid", options.keyid)
        return jwt.encode(claims, key, algorithm=algorithm, headers=header)

    def verify_jwt(
        self, token: str, options: JwtVerifyOptions, public_key: JwtKey | None = None
    ) -> JwtPayload | str:
        header = jwt.get_unverified_header(token)
        algorithm = header.get("alg")
        algorithms = (
            options.algorithms if options.algorithms is not None else ALGORITHMS
        )
        if (
            isinstance(algorithms, str)
            or not algorithms
            or any(
                not isinstance(item, str) or item not in ALGORITHMS
                for item in algorithms
            )
        ):
            raise ValueError(
                "JWT algorithms must be a nonempty sequence of supported algorithms"
            )
        if not isinstance(algorithm, str) or algorithm not in algorithms:
            raise jwt.InvalidAlgorithmError("The JWT algorithm is not permitted")
        key = prepare_jwt_key(public_key, algorithm, signing=False)
        audience = _claim_sequence(options.audience, "audience")
        issuer = _claim_sequence(options.issuer, "issuer")
        subject = options.subject
        if subject is not None and (
            not isinstance(subject, str) or not subject.strip()
        ):
            raise TypeError("JWT subject must be a nonempty string")
        tolerance = options.clock_tolerance
        if not _finite_number(tolerance) or tolerance < 0:
            raise ValueError("JWT clock tolerance must be finite and nonnegative")
        verified = jwt.PyJWS().decode_complete(
            token, key=key, algorithms=[algorithm], options={"verify_signature": True}
        )
        raw = verified["payload"]
        payload = _claims_payload(raw, json_only=header.get("typ") == "JWT")
        if isinstance(payload, dict):
            self._validate_claims(payload, options, audience, issuer, subject)
        elif (
            audience is not None
            or issuer is not None
            or subject is not None
            or options.max_age is not None
        ):
            raise jwt.InvalidTokenError(
                "JWT claims are required for the requested restrictions"
            )
        return self._result(
            token, verified["header"], payload, complete=options.complete
        )

    @staticmethod
    def _validate_claims(
        payload: dict[str, object],
        options: JwtVerifyOptions,
        audience: str | tuple[str, ...] | None,
        issuer: str | tuple[str, ...] | None,
        subject: str | None,
    ) -> None:
        now = int(time.time())
        tolerance = options.clock_tolerance
        dates: dict[str, int | float] = {}
        for name in ("nbf", "exp", "iat"):
            if name in payload:
                value = payload[name]
                if not _finite_number(value):
                    raise jwt.InvalidTokenError(f"Invalid JWT {name} claim")
                dates[name] = value
        if "nbf" in dates and dates["nbf"] > now + tolerance:
            raise jwt.ImmatureSignatureError("JWT is not yet valid")
        if "exp" in dates and dates["exp"] <= now - tolerance:
            raise jwt.ExpiredSignatureError("JWT has expired")
        if options.max_age is not None:
            issued = dates.get("iat")
            if issued is None:
                raise jwt.InvalidTokenError("The JWT issued-at claim is required")
            if issued + _duration(options.max_age) <= now - tolerance:
                raise jwt.ExpiredSignatureError("JWT exceeded maxAge")
        if audience is not None:
            targets = (audience,) if isinstance(audience, str) else audience
            actual = payload.get("aud")
            entries = actual if isinstance(actual, list) else [actual]
            if not any(entry in targets for entry in entries):
                raise jwt.InvalidAudienceError("JWT audience does not match")
        if issuer is not None and payload.get("iss") not in (
            (issuer,) if isinstance(issuer, str) else issuer
        ):
            raise jwt.InvalidIssuerError("JWT issuer does not match")
        if subject is not None and payload.get("sub") != subject:
            raise InvalidSubjectError("JWT subject does not match")

    @staticmethod
    def _result(
        token: str, header: JwtPayload, payload: JwtPayload | str, *, complete: bool
    ) -> JwtPayload | str:
        if complete:
            return {
                "header": header,
                "payload": payload,
                "signature": token.rsplit(".", 1)[1],
            }
        return payload

    def decode(
        self, token: str, options: JwtDecodeOptions | None = None
    ) -> JwtPayload | str | None:
        options = options or JwtDecodeOptions()
        try:
            decoded = jwt.PyJWS().decode_complete(
                token, options={"verify_signature": False}
            )
            payload = _claims_payload(
                decoded["payload"],
                json_only=options.json or decoded["header"].get("typ") == "JWT",
            )
            return self._result(
                token, decoded["header"], payload, complete=options.complete
            )
        except (jwt.InvalidTokenError, UnicodeError, ValueError):
            return None
