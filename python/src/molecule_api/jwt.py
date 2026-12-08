"""Application-scoped JWT signing, verification and key generation."""

import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Protocol, runtime_checkable

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from molecule_api.bond import BondRegistry
from molecule_api.config import parse_config_number
from molecule_api.file_lock import file_lock

ALGORITHMS = frozenset(
    f"{family}{size}" for family in ("RS", "HS", "ES", "PS") for size in (256, 384, 512)
)
DEFAULT_ALGORITHM = "RS256"
DEFAULT_EXPIRES = 604_800
DEFAULT_REFRESH = 3_600
type JwtPayload = Mapping[str, object]
type JwtKey = str | bytes


@dataclass(frozen=True)
class JwtSignOptions:
    algorithm: str | None = None
    expires_in: int | float | str | None = None
    not_before: int | float | str | None = None
    audience: str | Sequence[str] | None = None
    issuer: str | None = None
    subject: str | None = None
    jwtid: str | None = None
    keyid: str | None = None
    header: Mapping[str, object] | None = None


@dataclass(frozen=True)
class JwtVerifyOptions:
    algorithms: Sequence[str] | None = None
    audience: str | Sequence[str] | None = None
    issuer: str | Sequence[str] | None = None
    subject: str | None = None
    clock_tolerance: int | float = 0
    max_age: int | float | str | None = None
    complete: bool = False
    ignore_expiration: bool = False
    ignore_not_before: bool = False


@dataclass(frozen=True)
class JwtDecodeOptions:
    complete: bool = False
    json: bool = False


@dataclass(frozen=True)
class JwtKeyPair:
    public_key: str
    private_key: str = field(repr=False)


@dataclass(frozen=True)
class JwtSettings:
    algorithm: str = DEFAULT_ALGORITHM
    expires_in: int | float = DEFAULT_EXPIRES
    refresh_in: int | float = DEFAULT_REFRESH
    public_key: JwtKey | None = field(default=None, repr=False)
    private_key: JwtKey | None = field(default=None, repr=False)

    @classmethod
    def from_environment(cls) -> "JwtSettings":
        algorithm = os.getenv("JWT_ALGORITHM") or DEFAULT_ALGORITHM
        return cls(
            algorithm=algorithm if algorithm in ALGORITHMS else DEFAULT_ALGORITHM,
            expires_in=parse_config_number(os.getenv("JWT_EXPIRES_TIME", ""))
            or DEFAULT_EXPIRES,
            refresh_in=parse_config_number(os.getenv("JWT_REFRESH_TIME", ""))
            or DEFAULT_REFRESH,
            public_key=_normalize_key(os.getenv("JWT_PUBLIC_KEY") or None),
            private_key=_normalize_key(os.getenv("JWT_PRIVATE_KEY") or None),
        )


@runtime_checkable
class JwtProvider(Protocol):
    def sign_jwt(
        self,
        payload: JwtPayload,
        options: JwtSignOptions,
        private_key: JwtKey | None = None,
    ) -> str: ...

    def verify_jwt(
        self, token: str, options: JwtVerifyOptions, public_key: JwtKey | None = None
    ) -> JwtPayload | str: ...

    def decode(
        self, token: str, options: JwtDecodeOptions | None = None
    ) -> JwtPayload | str | None: ...


@runtime_checkable
class AsyncJwtProvider(Protocol):
    async def sign_async(self, payload: JwtPayload) -> str: ...
    async def verify_async(self, token: str) -> JwtPayload: ...
    def decode(
        self, token: str, options: JwtDecodeOptions | None = None
    ) -> JwtPayload | None: ...


def generate_key_pair() -> JwtKeyPair:
    """Generate an RSA-2048 pair as SPKI and PKCS8 PEM strings."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return JwtKeyPair(
        public_key=key.public_key()
        .public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        .decode("ascii"),
        private_key=key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode("ascii"),
    )


def _normalize_key(value: JwtKey | None) -> JwtKey | None:
    if isinstance(value, str) and "\\n" in value and "\n" not in value:
        return value.replace("\\n", "\n")
    return value


def _public_key(private: JwtKey, algorithm: str) -> JwtKey:
    if algorithm.startswith("HS"):
        return private
    try:
        key = serialization.load_pem_private_key(
            private.encode() if isinstance(private, str) else private, password=None
        )
        return (
            key.public_key()
            .public_bytes(
                serialization.Encoding.PEM,
                serialization.PublicFormat.SubjectPublicKeyInfo,
            )
            .decode("ascii")
        )
    except (TypeError, ValueError):
        raise ValueError(
            "A public JWT key could not be derived from the configured private key"
        ) from None


def _key_directory() -> tuple[Path, str]:
    environment = os.getenv("NODE_ENV") or "development"
    if (
        Path(environment).name != environment
        or environment in {".", ".."}
        or "\\" in environment
    ):
        raise ValueError("NODE_ENV must be a single JWT key directory name")
    return Path(os.getenv("JWT_KEYS_DIR") or ".keys") / environment, environment


def _write_key(path: Path, material: JwtKey, permissions: int) -> None:
    staged: Path | None = None
    try:
        with NamedTemporaryFile(
            "wb", dir=path.parent, prefix=".jwt-", delete=False
        ) as handle:
            staged = Path(handle.name)
            handle.write(material.encode() if isinstance(material, str) else material)
            handle.flush()
            os.fsync(handle.fileno())
        staged.chmod(permissions)
        staged.replace(path)
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)


def write_keys(output_path: str | Path | None = None) -> None:
    """Write a new PEM pair using stable paths and an owner-only private key."""
    directory = Path(output_path) if output_path is not None else _key_directory()[0]
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    with file_lock(directory / ".jwt.lock"):
        pair = generate_key_pair()
        _write_key(directory / "jwt_private_key.pem", pair.private_key, 0o600)
        _write_key(directory / "jwt_public_key.pem", pair.public_key, 0o644)


def resolve_key_settings(settings: JwtSettings) -> JwtSettings:
    """Read configured keys or lazily persist a development signing pair."""
    private, public = settings.private_key, settings.public_key
    if private is not None:
        return replace(
            settings,
            public_key=public
            if public is not None
            else _public_key(private, settings.algorithm),
        )
    directory, environment = _key_directory()
    private_path = directory / "jwt_private_key.pem"
    public_path = directory / "jwt_public_key.pem"
    legacy = Path("node_modules/@molecule/.keys") / environment
    legacy_private = legacy / private_path.name
    legacy_public = legacy / public_path.name
    if (
        environment == "production"
        and not private_path.is_file()
        and not (legacy_private.is_file() and legacy_public.is_file())
    ):
        raise RuntimeError(
            "JWT_PRIVATE_KEY or a persisted private key is required in production"
        )
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    with file_lock(directory / ".jwt.lock"):
        if private_path.is_file():
            private = private_path.read_text(encoding="utf-8")
        elif legacy_private.is_file() and legacy_public.is_file():
            private = legacy_private.read_text(encoding="utf-8")
            _public_key(private, settings.algorithm)
            _write_key(private_path, private, 0o600)
        elif environment == "production":
            raise RuntimeError(
                "JWT_PRIVATE_KEY or a persisted private key is required in production"
            )
        else:
            if not settings.algorithm.startswith(("RS", "PS")):
                raise ValueError(
                    "The configured JWT algorithm requires an explicit signing key"
                )
            private = generate_key_pair().private_key
            _write_key(private_path, private, 0o600)
        if public is None:
            public = _public_key(private, settings.algorithm)
            if not settings.algorithm.startswith("HS") and (
                not public_path.is_file()
                or public_path.read_text(encoding="utf-8") != public
            ):
                _write_key(public_path, public, 0o644)
    return replace(settings, private_key=private, public_key=public)


class Jwt:
    def __init__(
        self, bonds: BondRegistry, settings: JwtSettings | None = None
    ) -> None:
        self._bonds = bonds
        self.settings = (
            settings if settings is not None else JwtSettings.from_environment()
        )

    def set_provider(self, provider: JwtProvider) -> None:
        self._bonds.bond("jwt", provider)

    def set_async_provider(self, provider: AsyncJwtProvider) -> None:
        self._bonds.bond("jwt", provider)

    def has_provider(self) -> bool:
        return self._bonds.is_bonded("jwt")

    def get_provider(self) -> JwtProvider:
        provider = self._bonds.require("jwt")
        if not isinstance(provider, JwtProvider):
            raise TypeError("The JWT bond must implement sign, verify and decode")
        return provider

    def sign(
        self,
        payload: JwtPayload,
        options: JwtSignOptions | None = None,
        private_key: JwtKey | None = None,
    ) -> str:
        if isinstance(self._bonds.get("jwt"), AsyncJwtProvider):
            raise TypeError("The active JWT provider requires asynchronous signing.")
        options = options or JwtSignOptions()
        configured = replace(
            options,
            algorithm=self.settings.algorithm
            if options.algorithm is None
            else options.algorithm,
            expires_in=self.settings.expires_in
            if options.expires_in is None
            else options.expires_in,
        )
        provider = self.get_provider()
        if private_key is None:
            private_key = resolve_key_settings(self.settings).private_key
        return provider.sign_jwt(payload, configured, private_key)

    def verify(
        self,
        token: str,
        options: JwtVerifyOptions | None = None,
        public_key: JwtKey | None = None,
    ) -> JwtPayload | str:
        options = options or JwtVerifyOptions()
        if options.algorithms is None:
            options = replace(options, algorithms=(self.settings.algorithm,))
        provider = self.get_provider()
        if public_key is None:
            public_key = self.settings.public_key
        if public_key is None:
            public_key = resolve_key_settings(self.settings).public_key
        return provider.verify_jwt(token, options, public_key)

    def decode(
        self, token: str, options: JwtDecodeOptions | None = None
    ) -> JwtPayload | str | None:
        return self.get_provider().decode(token, options)

    async def sign_async(self, payload: JwtPayload) -> str:
        provider = self._bonds.get("jwt")
        if isinstance(provider, AsyncJwtProvider):
            return await provider.sign_async(payload)
        return self.sign(payload)

    async def verify_async(self, token: str) -> JwtPayload | str:
        provider = self._bonds.get("jwt")
        if isinstance(provider, AsyncJwtProvider):
            return await provider.verify_async(token)
        return self.verify(token)

    async def decode_async(self, token: str) -> JwtPayload | str | None:
        provider = self._bonds.get("jwt")
        if isinstance(provider, AsyncJwtProvider):
            return provider.decode(token)
        return self.decode(token)
