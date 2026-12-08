"""Password and JWT adapters compatible with the upstream credential formats."""

import asyncio
import hashlib
import hmac
import re
import secrets
import time
from collections.abc import Mapping

import bcrypt
import jwt

from molecule_api.analytics import Analytics
from molecule_api.bonds.jsonwebtoken import JsonWebTokens, prepare_jwt_key
from molecule_api.jwt import (
    ALGORITHMS,
    JwtDecodeOptions,
    JwtKey,
    JwtPayload,
    JwtSignOptions,
    JwtVerifyOptions,
)
from molecule_api.secrets import COMMON_SECRETS
from molecule_api.security import PasswordTooLong, password_rounds

_SCRYPT_PREFIX = "$scrypt$32768$8$3$"
_SCRYPT_HASH = re.compile(r"\$scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})")
_LEGACY_BCRYPT_HASH = re.compile(r"\$2[aby]\$(?:0[4-9]|1[0-6])\$[./A-Za-z0-9]{53}")


def _bcrypt_cost(rounds: float) -> int:
    if (
        not isinstance(rounds, (int, float))
        or isinstance(rounds, bool)
        or not (4 <= rounds <= 16 and int(rounds) == rounds)
    ):
        raise ValueError("Explicit bcrypt cost must be an integer from 4 to 16")
    return int(rounds)


def _bcrypt_password_bytes(password: str) -> bytes:
    try:
        return password.encode()
    except UnicodeEncodeError:
        # bcryptjs combines surrogate pairs and preserves standalone code units.
        return (
            password.encode("utf-16-le", "surrogatepass")
            .decode("utf-16-le", "surrogatepass")
            .encode("utf-8", "surrogatepass")
        )


class BcryptPassword:
    """Use bcrypt with the upstream default work factor."""

    def __init__(self, rounds: int | None = None) -> None:
        self._explicit_rounds = _bcrypt_cost(rounds) if rounds is not None else None
        self._dummy = bcrypt.hashpw(b"placeholder", bcrypt.gensalt(self.rounds))
        self._analytics: Analytics | None = None

    def set_default_analytics(self, analytics: Analytics) -> None:
        self._analytics = analytics

    @property
    def rounds(self) -> int:
        return self._explicit_rounds or _bcrypt_cost(
            password_rounds(require_integer=True)
        )

    async def hash(self, password: str, salt_rounds: float | None = None) -> str:
        """Reject overlength inputs when creating a new bcrypt credential."""
        encoded = _bcrypt_password_bytes(password)
        if len(encoded) > 72:
            raise PasswordTooLong("bcrypt passwords must be at most 72 UTF-8 bytes")
        rounds = self.rounds if salt_rounds is None else _bcrypt_cost(salt_rounds)
        try:
            digest = await asyncio.to_thread(
                bcrypt.hashpw, encoded, bcrypt.gensalt(rounds)
            )
        except Exception:
            if self._analytics is not None:
                self._analytics.track_bond_failure(
                    "password-bcrypt",
                    "hash",
                    RuntimeError(),
                    public_message="bcrypt hashing failed.",
                )
            raise
        return digest.decode("ascii")

    async def compare(self, password: str, digest: str) -> bool:
        """Compare an existing bcrypt credential with the Node byte-limit behavior."""
        if not isinstance(digest, str):
            raise TypeError("compare() needs the stored hash as a string")
        return await self.verify(password, digest)

    async def verify(self, password: str, digest: str | None) -> bool:
        """Perform comparable password work for known and unknown accounts."""
        encoded = _bcrypt_password_bytes(password)[:72]
        try:
            return await asyncio.to_thread(self._verify, encoded, digest)
        except Exception:
            if self._analytics is not None:
                self._analytics.track_bond_failure(
                    "password-bcrypt",
                    "compare",
                    RuntimeError(),
                    public_message="bcrypt verification failed.",
                )
            raise

    def _verify(self, encoded: bytes, digest: str | None) -> bool:
        try:
            matches = bcrypt.checkpw(
                encoded, digest.encode() if digest else self._dummy
            )
        except ValueError:
            # Invalid stored credentials still incur the dummy bcrypt check.
            bcrypt.checkpw(encoded, self._dummy)
            return False
        return bool(digest and matches)


class ScryptPassword:
    """Create portable scrypt hashes and verify existing bcrypt credentials."""

    @staticmethod
    def _derive(password: str, salt: bytes) -> bytes:
        encoded = (
            password.encode("utf-16-le", "surrogatepass")
            .decode("utf-16-le", "replace")
            .encode()
        )
        return hashlib.scrypt(
            encoded, salt=salt, n=32768, r=8, p=3, dklen=32, maxmem=40 * 1024 * 1024
        )

    async def hash(self, password: str, salt_rounds: float | None = None) -> str:
        """Use the published, fixed scrypt profile for every new credential."""
        salt = secrets.token_bytes(16)
        derived = await asyncio.to_thread(self._derive, password, salt)
        return f"{_SCRYPT_PREFIX}{salt.hex()}${derived.hex()}"

    async def compare(self, password: str, digest: str) -> bool:
        if match := _SCRYPT_HASH.fullmatch(digest):
            salt, expected = (bytes.fromhex(value) for value in match.groups())
            actual = await asyncio.to_thread(self._derive, password, salt)
            return hmac.compare_digest(actual, expected)
        if not _LEGACY_BCRYPT_HASH.fullmatch(digest):
            return False
        try:
            return await asyncio.to_thread(
                bcrypt.checkpw,
                _bcrypt_password_bytes(password)[:72],
                digest.encode("ascii"),
            )
        except ValueError:
            return False

    async def verify(self, password: str, digest: str | None) -> bool:
        """Apply password work even when the account has no supported stored hash."""
        if digest is not None and (
            _SCRYPT_HASH.fullmatch(digest) or _LEGACY_BCRYPT_HASH.fullmatch(digest)
        ):
            return await self.compare(password, digest)
        await asyncio.to_thread(self._derive, password, bytes(16))
        return False


class JwtSessionTokens:
    """Sign and verify JWTs using explicitly configured signing keys and algorithm."""

    secret_definitions = (
        COMMON_SECRETS["JWT_PRIVATE_KEY"],
        COMMON_SECRETS["JWT_PUBLIC_KEY"],
    )

    def __init__(
        self, private_key: JwtKey, public_key: JwtKey, algorithm: str = "RS256"
    ) -> None:
        if algorithm not in ALGORITHMS:
            raise ValueError(
                "Unsupported JWT_ALGORITHM for the Python session provider"
            )
        self._algorithm = algorithm
        self._private_key = private_key
        self._public_key = public_key
        self._signing_key = prepare_jwt_key(private_key, algorithm, signing=True)
        self._verification_key = prepare_jwt_key(public_key, algorithm, signing=False)
        self._tokens = JsonWebTokens()

    def sign(self, claims: Mapping[str, str], lifetime: int) -> str:
        """Sign session claims with issued-at and expiry timestamps."""
        now = int(time.time())
        return jwt.encode(
            {**claims, "iat": now, "exp": now + lifetime},
            self._signing_key,
            algorithm=self._algorithm,
        )

    def verify(self, token: str) -> Mapping[str, object] | None:
        """Reject invalid, expired or unsigned JWTs."""
        try:
            return jwt.decode(
                token,
                self._verification_key,
                algorithms=[self._algorithm],
                options={"require": ["exp", "iat"]},
            )
        except jwt.InvalidTokenError:
            return None

    def sign_jwt(
        self,
        payload: JwtPayload,
        options: JwtSignOptions,
        private_key: JwtKey | None = None,
    ) -> str:
        return self._tokens.sign_jwt(
            payload, options, self._private_key if private_key is None else private_key
        )

    def verify_jwt(
        self, token: str, options: JwtVerifyOptions, public_key: JwtKey | None = None
    ) -> JwtPayload | str:
        return self._tokens.verify_jwt(
            token, options, self._public_key if public_key is None else public_key
        )

    def decode(
        self, token: str, options: JwtDecodeOptions | None = None
    ) -> JwtPayload | str | None:
        return self._tokens.decode(token, options)
