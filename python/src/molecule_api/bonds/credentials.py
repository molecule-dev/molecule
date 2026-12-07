"""Password and JWT adapters compatible with the upstream credential formats."""

import asyncio
import time
from collections.abc import Mapping

import bcrypt
import jwt

from molecule_api.security import PasswordTooLong, password_rounds


def _bcrypt_cost(rounds: float) -> int:
    if isinstance(rounds, bool) or not (4 <= rounds <= 16 and int(rounds) == rounds):
        raise ValueError("Explicit bcrypt cost must be an integer from 4 to 16")
    return int(rounds)


class BcryptPassword:
    """Use bcrypt with the upstream default work factor."""

    def __init__(self, rounds: int | None = None) -> None:
        self._explicit_rounds = _bcrypt_cost(rounds) if rounds is not None else None
        self._dummy = bcrypt.hashpw(b"placeholder", bcrypt.gensalt(self.rounds))

    @property
    def rounds(self) -> int:
        return self._explicit_rounds or _bcrypt_cost(
            password_rounds(require_integer=True)
        )

    async def hash(self, password: str, salt_rounds: float | None = None) -> str:
        """Reject overlength inputs when creating a new bcrypt credential."""
        encoded = password.encode()
        if len(encoded) > 72:
            raise PasswordTooLong("bcrypt passwords must be at most 72 UTF-8 bytes")
        rounds = self.rounds if salt_rounds is None else _bcrypt_cost(salt_rounds)
        return (
            await asyncio.to_thread(bcrypt.hashpw, encoded, bcrypt.gensalt(rounds))
        ).decode()

    async def compare(self, password: str, digest: str) -> bool:
        """Compare an existing bcrypt credential with the Node byte-limit behavior."""
        if not isinstance(digest, str):
            raise TypeError("compare() needs the stored hash as a string")
        return await self.verify(password, digest)

    async def verify(self, password: str, digest: str | None) -> bool:
        """Perform comparable password work for known and unknown accounts."""
        return await asyncio.to_thread(self._verify, password.encode()[:72], digest)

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


class JwtSessionTokens:
    """Sign and verify JWTs using explicitly configured signing keys and algorithm."""

    def __init__(
        self, private_key: str, public_key: str, algorithm: str = "RS256"
    ) -> None:
        if algorithm not in ("RS256", "RS384", "RS512", "HS256", "HS384", "HS512"):
            raise ValueError(
                "Unsupported JWT_ALGORITHM for the Python session provider"
            )
        self._algorithm = algorithm
        selected = jwt.get_algorithm_by_name(algorithm)
        self._signing_key = selected.prepare_key(private_key)
        self._verification_key = selected.prepare_key(public_key)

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
