"""Password and JWT adapters compatible with the upstream credential formats."""

import asyncio
import time
from collections.abc import Mapping

import bcrypt
import jwt


class BcryptPassword:
    """Use bcrypt with the upstream default work factor."""

    def __init__(self, rounds: int = 12) -> None:
        self.rounds = rounds
        self._dummy = bcrypt.hashpw(b"placeholder", bcrypt.gensalt(rounds))

    async def hash(self, password: str) -> str:
        """Return a bcrypt hash using the same byte limit as the Node implementation."""
        return (
            await asyncio.to_thread(
                bcrypt.hashpw, password.encode()[:72], bcrypt.gensalt(self.rounds)
            )
        ).decode()

    async def verify(self, password: str, digest: str | None) -> bool:
        """Perform comparable password work for known and unknown accounts."""
        encoded = password.encode()[:72]
        try:
            matches = await asyncio.to_thread(
                bcrypt.checkpw, encoded, digest.encode() if digest else self._dummy
            )
        except ValueError:
            # An invalid stored digest must not make rejection observably cheaper.
            await asyncio.to_thread(bcrypt.checkpw, encoded, self._dummy)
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
