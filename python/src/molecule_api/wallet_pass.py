"""Sign Apple Wallet archives and Google Wallet save links locally."""

import hashlib
import json
import re
import time
import zlib
from collections.abc import Awaitable, Callable, Mapping, Sequence
from pathlib import PurePosixPath
from struct import Struct
from typing import Literal, NotRequired, Protocol, TypedDict
from urllib.parse import unquote

import jwt
from cryptography import x509
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPrivateKey
from cryptography.hazmat.primitives.serialization import pkcs7

PKPASS_CONTENT_TYPE = "application/vnd.apple.pkpass"
_LOCAL_ZIP_HEADER = Struct("<IHHHHHIIIHH")
_CENTRAL_ZIP_HEADER = Struct("<IHHHHHHIIIHHHHHII")
_END_OF_ZIP = Struct("<IHHHHIIH")
GOOGLE_SAVE_URL = "https://pay.google.com/gp/v/save/"
_RESERVED_FILES = {"pass.json", "manifest.json", "signature"}
_DEFAULT_ORIGINS = ("https://wallet.google",)

type ApplePassStyle = Literal[
    "boardingPass", "coupon", "eventTicket", "generic", "storeCard"
]
type ApplePassAssets = Mapping[str, bytes | bytearray | memoryview]
type ApplePassData = Mapping[str, object]
type GoogleWalletClass = Mapping[str, object]
type GoogleWalletObject = Mapping[str, object]
type GoogleWalletPassType = Literal[
    "eventTicket",
    "offer",
    "coupon",
    "loyalty",
    "giftCard",
    "flight",
    "transit",
    "generic",
]


class ApplePassCertificates(TypedDict):
    signerCertPem: str
    signerKeyPem: str
    wwdrCertPem: str
    password: NotRequired[str]


class CreateApplePassOptions(TypedDict):
    passData: ApplePassData
    certificates: ApplePassCertificates
    assets: NotRequired[ApplePassAssets]


class ZipFileEntry(TypedDict):
    name: str
    data: bytes


def build_zip_buffer(entries: Sequence[ZipFileEntry]) -> bytes:
    """Write the uncompressed ZIP records used by PassKit and the TypeScript bond."""
    files = bytearray()
    directory = bytearray()
    for entry in entries:
        name = entry["name"].encode("utf-8")
        data = entry["data"]
        flags = 0 if name.isascii() else 0x0800
        metadata = (flags, 0, 0, 0, crc32(data), len(data), len(data), len(name), 0)
        directory.extend(_CENTRAL_ZIP_HEADER.pack(
            0x02014B50, 0x031E, 20, *metadata, 0, 0, 0, 0, len(files)
        ))
        directory.extend(name)
        files.extend(_LOCAL_ZIP_HEADER.pack(0x04034B50, 20, *metadata))
        files.extend(name)
        files.extend(data)
    trailer = _END_OF_ZIP.pack(
        0x06054B50, 0, 0, len(entries), len(entries), len(directory), len(files), 0
    )
    return b"".join((files, directory, trailer))


def sha1_hex(data: bytes) -> str:
    """Compute the checksum specified by Apple's Wallet manifest format."""
    return hashlib.sha1(data, usedforsecurity=False).hexdigest()


def crc32(data: bytes) -> int:
    """Compute a ZIP entry's unsigned CRC-32 checksum."""
    return zlib.crc32(data)


class GoogleWalletServiceAccount(TypedDict):
    clientEmail: str
    privateKey: str


class CreateGoogleWalletJwtOptions(TypedDict):
    passClass: GoogleWalletClass
    passObject: GoogleWalletObject
    serviceAccount: GoogleWalletServiceAccount
    origins: NotRequired[Sequence[str]]
    passType: NotRequired[GoogleWalletPassType]


def _json(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).encode()


def _asset_name(name: str) -> str:
    path = PurePosixPath(name)
    if (
        not name
        or not path.parts
        or name in _RESERVED_FILES
        or path.is_absolute()
        or str(path) != name
        or any(part == ".." for part in path.parts)
        or re.match(r"^[A-Za-z]:", name)
        or re.search(r"[\\\x00-\x1f\x7f]", name)
    ):
        raise ValueError("Invalid Apple Wallet asset filename.")
    return name


def _certificate(pem: str, diagnostic: str) -> x509.Certificate:
    try:
        return x509.load_pem_x509_certificate(pem.encode())
    except (UnsupportedAlgorithm, ValueError):
        raise ValueError(diagnostic) from None


def _signature(manifest: bytes, certificates: ApplePassCertificates) -> bytes:
    leaf = _certificate(
        certificates["signerCertPem"],
        "Invalid Apple Wallet signer certificate (signerCertPem).",
    )
    wwdr = _certificate(
        certificates["wwdrCertPem"],
        "Invalid Apple WWDR intermediate certificate (wwdrCertPem).",
    )
    password = certificates.get("password")
    try:
        key = serialization.load_pem_private_key(
            certificates["signerKeyPem"].encode(),
            password=password.encode() if password else None,
        )
        if not isinstance(key, RSAPrivateKey):
            raise TypeError("Expected an RSA key")
        if key.public_key() != leaf.public_key():
            raise ValueError("Key does not match certificate")
    except (UnsupportedAlgorithm, TypeError, ValueError):
        raise ValueError(
            "Invalid Apple Wallet signer private key (signerKeyPem)."
        ) from None
    return (
        pkcs7.PKCS7SignatureBuilder()
        .set_data(manifest)
        .add_signer(leaf, key, hashes.SHA256())
        .add_certificate(wwdr)
        .sign(
            serialization.Encoding.DER,
            [pkcs7.PKCS7Options.DetachedSignature, pkcs7.PKCS7Options.Binary],
        )
    )


async def create_apple_pass(
    pass_data: ApplePassData,
    certificates: ApplePassCertificates,
    assets: ApplePassAssets | None = None,
) -> bytes:
    entries = {"pass.json": _json(dict(pass_data))}
    for name, asset in (assets or {}).items():
        entries[_asset_name(name)] = bytes(asset)
    # PassKit specifies SHA-1 checksums in the manifest and authenticates it with CMS.
    manifest = _json({name: sha1_hex(contents) for name, contents in entries.items()})
    entries["manifest.json"] = manifest
    entries["signature"] = _signature(manifest, certificates)
    return build_zip_buffer(
        [{"name": name, "data": contents} for name, contents in entries.items()]
    )


def create_google_wallet_jwt(
    pass_class: GoogleWalletClass,
    pass_object: GoogleWalletObject,
    service_account: GoogleWalletServiceAccount,
    origins: Sequence[str] = _DEFAULT_ORIGINS,
    pass_type: GoogleWalletPassType = "eventTicket",
) -> str:
    kind = "offer" if pass_type == "coupon" else pass_type
    if kind not in {
        "eventTicket",
        "offer",
        "loyalty",
        "giftCard",
        "flight",
        "transit",
        "generic",
    }:
        raise ValueError("Unsupported Google Wallet pass type.")
    payload = {
        "iss": service_account["clientEmail"],
        "aud": "google",
        "typ": "savetowallet",
        "iat": int(time.time()),
        "origins": list(origins),
        "payload": {
            f"{kind}Classes": [dict(pass_class)],
            f"{kind}Objects": [dict(pass_object)],
        },
    }
    try:
        return jwt.api_jws.encode(
            _json(payload), service_account["privateKey"], algorithm="RS256"
        )
    except (jwt.PyJWTError, UnsupportedAlgorithm, TypeError, ValueError):
        raise ValueError(
            "Failed to sign Google Wallet JWT with the provided service-account private key."
        ) from None


class WalletPassRequest(TypedDict, total=False):
    params: Mapping[str, str]


class WalletPassResponse(Protocol):
    def set_header(self, name: str, value: str) -> None: ...
    def set_status(self, status: int) -> None: ...
    def send_buffer(self, body: bytes) -> None: ...
    def send_json(self, body: Mapping[str, str]) -> None: ...
    def redirect(self, url: str) -> None: ...


type ApplePassResolver = Callable[[str], Awaitable[CreateApplePassOptions | None]]
type GoogleWalletPassResolver = Callable[
    [str], Awaitable[CreateGoogleWalletJwtOptions | None]
]
type WalletPassHandler = Callable[
    [WalletPassRequest, WalletPassResponse], Awaitable[None]
]


def _pass_id(request: WalletPassRequest, response: WalletPassResponse) -> str | None:
    raw = request.get("params", {}).get("passId")
    if not isinstance(raw, str) or not raw:
        response.set_status(400)
        response.send_json({"error": "Missing path parameter `:passId`."})
        return None
    if re.search(r"%(?![0-9a-fA-F]{2})", raw):
        return raw
    try:
        return unquote(raw, errors="strict")
    except UnicodeDecodeError:
        return raw


def _missing(response: WalletPassResponse) -> None:
    response.set_status(404)
    response.send_json({"error": "Pass not found."})


def create_apple_pass_handler(
    resolve: ApplePassResolver, *, file_name: Callable[[str], str] | None = None
) -> WalletPassHandler:
    async def handle(request: WalletPassRequest, response: WalletPassResponse) -> None:
        if (pass_id := _pass_id(request, response)) is None:
            return
        if (data := await resolve(pass_id)) is None:
            _missing(response)
            return
        content = await create_apple_pass(
            data["passData"], data["certificates"], data.get("assets")
        )
        name = file_name(pass_id) if file_name else f"{pass_id}.pkpass"
        safe_name = re.sub(r'["\\\x00-\x1f\x7f]', "_", name)
        response.set_header("Content-Type", PKPASS_CONTENT_TYPE)
        response.set_header("Content-Length", str(len(content)))
        response.set_header(
            "Content-Disposition", f'attachment; filename="{safe_name}"'
        )
        response.set_status(200)
        response.send_buffer(content)

    return handle


def create_google_wallet_pass_handler(
    resolve: GoogleWalletPassResolver, *, save_url_prefix: str = GOOGLE_SAVE_URL
) -> WalletPassHandler:
    async def handle(request: WalletPassRequest, response: WalletPassResponse) -> None:
        if (pass_id := _pass_id(request, response)) is None:
            return
        if (data := await resolve(pass_id)) is None:
            _missing(response)
            return
        token = create_google_wallet_jwt(
            data["passClass"],
            data["passObject"],
            data["serviceAccount"],
            data.get("origins", _DEFAULT_ORIGINS),
            data.get("passType", "eventTicket"),
        )
        response.redirect(save_url_prefix + token)

    return handle
