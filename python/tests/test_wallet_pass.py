"""Verify locally signed Wallet archives and save URLs with fixture keys."""

import asyncio
import hashlib
import io
import json
import shutil
from datetime import UTC, datetime, timedelta
from zipfile import ZipFile

import jwt
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs7
from cryptography.x509.oid import NameOID

from molecule_api.wallet_pass import (
    PKPASS_CONTENT_TYPE,
    build_zip_buffer,
    crc32,
    create_apple_pass,
    create_apple_pass_handler,
    create_google_wallet_jwt,
    create_google_wallet_pass_handler,
    sha1_hex,
)

_PASS = {
    "formatVersion": 1,
    "passTypeIdentifier": "pass.org.example.fixture",
    "teamIdentifier": "FIXTURE000",
    "serialNumber": "fixture-1",
    "organizationName": "Fixture café",
    "description": "Demo event",
    "eventTicket": {"primaryFields": [{"key": "event", "value": "Demo event"}]},
}


def test_wallet_zip_helpers_preserve_paths_and_checksums():
    data = b"123456789"
    bundle = build_zip_buffer([{"name": "nested/fixture.txt", "data": data}])
    with ZipFile(io.BytesIO(bundle)) as package:
        assert package.read("nested/fixture.txt") == data
        assert package.getinfo("nested/fixture.txt").CRC == crc32(data) == 0xCBF43926
    assert sha1_hex(data) == "f7c3bc1d808e04732adf679965ccc34ca7ae3441"


@pytest.fixture(scope="module")
def wallet_keys():
    parent = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    leaf = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    intermediate = x509.Name(
        [x509.NameAttribute(NameOID.COMMON_NAME, "Wallet local intermediate")]
    )
    leaf_name = x509.Name(
        [x509.NameAttribute(NameOID.COMMON_NAME, "Wallet local signer")]
    )
    now = datetime.now(UTC)

    def certificate(name, key, is_ca):
        return (
            x509.CertificateBuilder()
            .subject_name(name)
            .issuer_name(intermediate)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=7))
            .add_extension(
                x509.BasicConstraints(ca=is_ca, path_length=None), critical=True
            )
            .sign(parent, hashes.SHA256())
        )

    cert = certificate(leaf_name, leaf, False)
    ca = certificate(intermediate, parent, True)
    bundle = {
        "signerCertPem": cert.public_bytes(serialization.Encoding.PEM).decode(),
        "signerKeyPem": leaf.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.BestAvailableEncryption(b"fixture-password"),
        ).decode(),
        "wwdrCertPem": ca.public_bytes(serialization.Encoding.PEM).decode(),
        "password": "fixture-password",
    }
    account = {
        "clientEmail": "wallet@example.org",
        "privateKey": leaf.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode(),
    }
    return bundle, account, leaf.public_key(), {cert.serial_number, ca.serial_number}


async def test_apple_manifest_and_detached_cms(wallet_keys, tmp_path):
    certificates, _, _, serials = wallet_keys
    attachment = b"fixture asset"
    archive = await create_apple_pass(
        _PASS,
        certificates,
        {"icon.png": attachment, "et.lproj/pass.strings": b"locale"},
    )
    with ZipFile(io.BytesIO(archive)) as package:
        assert set(package.namelist()) == {
            "pass.json",
            "manifest.json",
            "signature",
            "icon.png",
            "et.lproj/pass.strings",
        }
        assert (
            json.loads(package.read("pass.json")) == _PASS
            and package.read("icon.png") == attachment
        )
        manifest = package.read("manifest.json")
        assert json.loads(manifest) == {
            name: hashlib.sha1(package.read(name), usedforsecurity=False).hexdigest()
            for name in ("pass.json", "icon.png", "et.lproj/pass.strings")
        }
        signature = package.read("signature")
    assert {
        cert.serial_number for cert in pkcs7.load_der_pkcs7_certificates(signature)
    } == serials
    openssl = shutil.which("openssl")
    if openssl:
        source, cms = tmp_path / "manifest.json", tmp_path / "signature"
        source.write_bytes(manifest)
        cms.write_bytes(signature)
        process = await asyncio.create_subprocess_exec(
            openssl,
            "cms",
            "-verify",
            "-binary",
            "-inform",
            "DER",
            "-in",
            str(cms),
            "-content",
            str(source),
            "-noverify",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        output, _ = await process.communicate()
        assert process.returncode == 0 and output == manifest
    with pytest.raises(ValueError, match="asset filename"):
        await create_apple_pass(_PASS, certificates, {"manifest.json": b"fixture"})
    with pytest.raises(ValueError, match="signer private key"):
        await create_apple_pass(_PASS, {**certificates, "password": "incorrect"})


def test_google_wallet_all_pass_types_and_vendor_claims(wallet_keys):
    _, account, public, _ = wallet_keys
    pass_class = {"id": "fixture.class"}
    obj = {"id": "fixture.object", "classId": pass_class["id"], "state": "ACTIVE"}
    for kind in (
        "eventTicket",
        "offer",
        "coupon",
        "loyalty",
        "giftCard",
        "flight",
        "transit",
        "generic",
    ):
        token = create_google_wallet_jwt(
            pass_class, obj, account, ["https://example.org"], kind
        )
        assert jwt.get_unverified_header(token) == {"typ": "JWT", "alg": "RS256"}
        claims = jwt.decode(
            token,
            public,
            algorithms=["RS256"],
            audience="google",
            issuer=account["clientEmail"],
        )
        payload_key = "offer" if kind == "coupon" else kind
        assert claims["typ"] == "savetowallet" and claims["origins"] == [
            "https://example.org"
        ]
        assert claims["payload"] == {
            payload_key + "Classes": [pass_class],
            payload_key + "Objects": [obj],
        }
    with pytest.raises(ValueError, match="private key") as error:
        create_google_wallet_jwt(
            pass_class, obj, {**account, "privateKey": "fixture-malformed-pem"}
        )
    assert "fixture-malformed-pem" not in str(error.value)


class _Response:
    def __init__(self):
        self.headers, self.status, self.body, self.location = {}, None, None, None

    def set_header(self, name, value):
        self.headers[name] = value

    def set_status(self, status):
        self.status = status

    def send_buffer(self, body):
        self.body = body

    send_json = send_buffer

    def redirect(self, url):
        self.location = url
        self.status = 302


async def test_wallet_handlers_decode_resolve_and_emit_response(wallet_keys):
    certificates, account, public, _ = wallet_keys

    async def apple(pass_id):
        return (
            {"passData": _PASS, "certificates": certificates}
            if pass_id == "ticket/1"
            else None
        )

    async def google(pass_id):
        if pass_id == "coupon+1":
            return {
                "passClass": {"id": "fixture.class"},
                "passObject": {"id": "fixture.pass"},
                "serviceAccount": account,
                "passType": "coupon",
            }
        return None

    apple_handler = create_apple_pass_handler(
        apple, file_name=lambda _: "wallet.pkpass"
    )
    google_handler = create_google_wallet_pass_handler(google)
    for handler in (apple_handler, google_handler):
        absent = _Response()
        await handler({}, absent)
        assert absent.status == 400
        missing = _Response()
        await handler({"params": {"passId": "unknown"}}, missing)
        assert missing.status == 404 and missing.body == {"error": "Pass not found."}
    download = _Response()
    await apple_handler({"params": {"passId": "ticket%2F1"}}, download)
    assert (
        download.status == 200
        and download.headers["Content-Type"] == PKPASS_CONTENT_TYPE
    )
    assert (
        download.headers["Content-Disposition"]
        == 'attachment; filename="wallet.pkpass"'
    )
    assert int(download.headers["Content-Length"]) == len(download.body)
    redirect = _Response()
    await google_handler({"params": {"passId": "coupon%2B1"}}, redirect)
    assert redirect.status == 302 and redirect.location.startswith(
        "https://pay.google.com/gp/v/save/"
    )
    token = redirect.location.rsplit("/", 1)[1]
    claims = jwt.decode(token, public, algorithms=["RS256"], audience="google")
    assert (
        claims["origins"] == ["https://wallet.google"]
        and "offerObjects" in claims["payload"]
    )
