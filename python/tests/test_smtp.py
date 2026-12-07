"""Exercise SMTP and STARTTLS against a local relay with test-only credentials."""

import asyncio
import ipaddress
import ssl
from base64 import b64decode
from datetime import UTC, datetime, timedelta
from email import policy
from email.parser import BytesParser
from uuid import uuid4

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from molecule_api.smtp import (
    SmtpAttachment,
    SmtpConfig,
    SmtpError,
    SmtpMessage,
    SmtpOAuth2Auth,
    SmtpPasswordAuth,
    connect_smtp,
)


@pytest.fixture
def smtp_tls(tmp_path):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "SMTP Test Relay")])
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(minutes=10))
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    certificate_file, key_file = tmp_path / "relay.crt", tmp_path / "relay.key"
    certificate_file.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    key_file.chmod(0o600)
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(certificate_file, key_file)
    return server, ssl.create_default_context(cafile=str(certificate_file))


@pytest.mark.parametrize(("secure", "require_tls"), [(True, False), (False, True)])
async def test_smtp_auth_tls_and_partial_recipients(
    smtp_tls, tmp_path, secure, require_tls
):
    server_tls, client_tls = smtp_tls
    credential = uuid4().hex
    mailbox = "sender@example.test"
    verified, delivered = [], []

    async def relay(reader, writer):
        tls = secure

        async def send(line):
            writer.write(line)
            await writer.drain()

        try:
            await send(b"220 smtp.example.test Fixture SMTP\r\n")
            while raw := await reader.readline():
                command, _, value = raw.rstrip().partition(b" ")
                match command.upper():
                    case b"EHLO":
                        if tls:
                            await send(
                                b"250-smtp.example.test\r\n250 AUTH PLAIN XOAUTH2\r\n"
                            )
                        else:
                            await send(b"250-smtp.example.test\r\n250 STARTTLS\r\n")
                    case b"STARTTLS":
                        await send(b"220 Ready to start TLS\r\n")
                        await writer.start_tls(server_tls)
                        tls = True
                    case b"AUTH":
                        scheme, encoded = value.split(b" ", 1)
                        supplied = b64decode(encoded).decode()
                        if secure:
                            valid = (
                                tls
                                and scheme == b"PLAIN"
                                and supplied == f"\0{mailbox}\0{credential}"
                            )
                        else:
                            valid = (
                                tls
                                and scheme == b"XOAUTH2"
                                and supplied
                                == f"user={mailbox}\x01auth=Bearer {credential}\x01\x01"
                            )
                        verified.append(valid)
                        await send(
                            b"235 Authenticated\r\n"
                            if valid
                            else f"535 {credential}\r\n".encode()
                        )
                    case b"MAIL":
                        await send(b"250 Sender accepted\r\n")
                    case b"RCPT":
                        await send(
                            b"550 Rejected recipient\r\n"
                            if b"rejected@" in value
                            else b"250 Recipient accepted\r\n"
                        )
                    case b"DATA":
                        await send(b"354 End data with a dot\r\n")
                        lines = []
                        while (line := await reader.readline()) not in (b".\r\n", b""):
                            lines.append(line[1:] if line.startswith(b"..") else line)
                        delivered.append(b"".join(lines))
                        await send(b"250 Message queued\r\n")
                    case _:
                        await send(b"500 Unexpected command\r\n")
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except OSError:
                pass

    server = await asyncio.start_server(
        relay, "127.0.0.1", 0, ssl=server_tls if secure else None
    )
    async with server:
        port = server.sockets[0].getsockname()[1]
        auth = (
            SmtpPasswordAuth(mailbox, credential)
            if secure
            else SmtpOAuth2Auth(mailbox, credential)
        )
        client = await connect_smtp(
            SmtpConfig("127.0.0.1", port, auth, secure=secure, require_tls=require_tls),
            tls_context=client_tls,
        )
        await client.verify()
        assert verified == [True] and not delivered
        attachment = tmp_path / "attachment.txt"
        attachment.write_bytes(b"Sample attachment")
        result = await client.send_mail(
            SmtpMessage(
                mailbox,
                ["recipient@example.test", "rejected@example.test"],
                "Fixture message",
                text=".A dot-stuffed line",
                bcc="blind@example.test",
                attachments=(SmtpAttachment("sample.txt", path=attachment),),
                headers={"X-Service-Test": ["one", "two"]},
            )
        )
        assert isinstance(result.message_id, str) and result.response == "250"
        assert result.accepted == ("recipient@example.test", "blind@example.test")
        assert result.rejected == ("rejected@example.test",)
        assert verified == [True, True]
        mime = BytesParser(policy=policy.default).parsebytes(delivered[0])
        assert mime["Bcc"] is None and mime["Message-ID"] == result.message_id
        assert mime.get_all("X-Service-Test") == ["one", "two"]
        assert (
            mime.get_body(preferencelist=("plain",)).get_content().strip()
            == ".A dot-stuffed line"
        )
        assert (
            next(mime.iter_attachments()).get_payload(decode=True)
            == b"Sample attachment"
        )
        await client.disconnect()
        await client.disconnect()
        with pytest.raises(SmtpError, match="disconnected"):
            await client.verify()
        wrong_auth = (
            SmtpPasswordAuth(mailbox, "incorrect")
            if secure
            else SmtpOAuth2Auth(mailbox, "incorrect")
        )
        wrong = await connect_smtp(
            SmtpConfig(
                "127.0.0.1", port, wrong_auth, secure=secure, require_tls=require_tls
            ),
            tls_context=client_tls,
        )
        with pytest.raises(SmtpError) as failure:
            await wrong.verify()
        assert (
            failure.value.code == "auth-failed" and failure.value.response_code == 535
        )
        if credential in str(failure.value) or credential in repr(auth):
            raise AssertionError("SMTP exposed authentication material")


async def test_smtp_rejects_missing_starttls_and_invalid_configuration():
    with pytest.raises(SmtpError) as configuration:
        await connect_smtp(SmtpConfig("", 123))
    assert configuration.value.code == "invalid-config"

    async def relay(reader, writer):
        try:
            writer.write(b"220 fixture SMTP\r\n")
            await writer.drain()
            await reader.readline()
            writer.write(b"250 fixture SMTP\r\n")
            await writer.drain()
            await reader.read()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(relay, "127.0.0.1", 0)
    async with server:
        client = await connect_smtp(
            SmtpConfig(
                "127.0.0.1", server.sockets[0].getsockname()[1], require_tls=True
            )
        )
        with pytest.raises(SmtpError, match="does not offer STARTTLS") as no_tls:
            await client.verify()
        assert no_tls.value.code == "tls-required"
