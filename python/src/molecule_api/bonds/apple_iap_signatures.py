"""Verify App Store ES256 payloads against Apple's pinned signing chain."""

from base64 import b64decode
from collections.abc import Mapping
from datetime import UTC, datetime
from importlib.resources import files

import jwt
from cryptography import x509
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec

_LEAF_PURPOSE = x509.ObjectIdentifier("1.2.840.113635.100.6.11.1")
_ISSUER_PURPOSE = x509.ObjectIdentifier("1.2.840.113635.100.6.2.1")
_ROOT_SHA256 = bytes.fromhex(
    "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179"
)


class AppleSigningError(RuntimeError):
    """An Apple certificate chain or payload signature could not be trusted."""


def apple_signing_root() -> x509.Certificate:
    """Load the public Apple Root CA G3 distributed with the source package."""
    source = files("molecule_api").joinpath("certificates", "apple-root-ca-g3.pem")
    root = x509.load_pem_x509_certificate(source.read_bytes())
    if root.fingerprint(hashes.SHA256()) != _ROOT_SHA256:
        raise AppleSigningError(
            "The Apple Root CA G3 certificate does not match its pinned fingerprint."
        )
    return root


def _check_certificate(
    certificate: x509.Certificate, now: datetime, *, ca: bool
) -> None:
    if not certificate.not_valid_before_utc <= now <= certificate.not_valid_after_utc:
        raise AppleSigningError(
            "An Apple signing certificate is outside its validity period."
        )
    constraints = certificate.extensions.get_extension_for_class(
        x509.BasicConstraints
    ).value
    usage = certificate.extensions.get_extension_for_class(x509.KeyUsage).value
    if (
        constraints.ca != ca
        or (ca and not usage.key_cert_sign)
        or (not ca and not usage.digital_signature)
    ):
        raise AppleSigningError(
            "An Apple signing certificate has an unexpected trust purpose."
        )


def verify_apple_jws(
    compact: str, root: x509.Certificate, *, now: datetime | None = None
) -> Mapping[str, object]:
    """Authenticate the protected header, Apple-issued chain, and compact payload."""
    try:
        header = jwt.get_unverified_header(compact)
        encoded = header.get("x5c")
        if (
            header.get("alg") != "ES256"
            or not isinstance(encoded, list)
            or len(encoded) not in {2, 3}
        ):
            raise AppleSigningError(
                "An Apple JWS requires ES256 and its signing certificate chain."
            )
        if not all(
            isinstance(certificate, str) and len(certificate) <= 16_384
            for certificate in encoded
        ):
            raise AppleSigningError(
                "An Apple JWS contains an invalid certificate chain."
            )
        chain = [
            x509.load_der_x509_certificate(b64decode(certificate, validate=True))
            for certificate in encoded
        ]
        leaf, issuer = chain[:2]
        if len(chain) == 3 and chain[2].fingerprint(
            hashes.SHA256()
        ) != root.fingerprint(hashes.SHA256()):
            raise AppleSigningError(
                "The Apple JWS chain does not terminate at the pinned root."
            )
        now = now if now is not None else datetime.now(UTC)
        _check_certificate(leaf, now, ca=False)
        _check_certificate(issuer, now, ca=True)
        _check_certificate(root, now, ca=True)
        leaf.extensions.get_extension_for_oid(_LEAF_PURPOSE)
        issuer.extensions.get_extension_for_oid(_ISSUER_PURPOSE)
        leaf.verify_directly_issued_by(issuer)
        issuer.verify_directly_issued_by(root)
        public_key = leaf.public_key()
        expected_curve = ec.SECP256R1
        if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(
            public_key.curve, expected_curve
        ):
            raise AppleSigningError(
                "The Apple JWS signing certificate does not use the expected curve."
            )
        return jwt.decode(
            compact, public_key, algorithms=["ES256"], options={"verify_aud": False}
        )
    except (
        ValueError,
        TypeError,
        RecursionError,
        jwt.PyJWTError,
        x509.ExtensionNotFound,
        x509.DuplicateExtension,
        InvalidSignature,
        UnsupportedAlgorithm,
    ):
        raise AppleSigningError("Apple JWS authentication failed.") from None
