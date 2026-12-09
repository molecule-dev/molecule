"""Exercise SMTP and STARTTLS against a local relay with test-only credentials."""

import asyncio
import json
import os
import shutil
from base64 import b64decode
from email import policy
from email.parser import BytesParser
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest
from molecule_api.smtp import (
    SmtpAttachment,
    SmtpConfig,
    SmtpError,
    SmtpMessage,
    SmtpOAuth2Auth,
    SmtpPasswordAuth,
    connect_smtp,
)


@pytest.mark.parametrize(("secure", "require_tls"), [(True, False), (False, True)])
async def test_smtp_auth_tls_and_partial_recipients(
    loopback_tls, tmp_path, secure, require_tls
):
    server_tls, client_tls = loopback_tls
    credential = uuid4().hex
    mailbox = "sender@example.test"
    verified, delivered, mail_options = [], [], []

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
                                b"250-smtp.example.test\r\n250-SMTPUTF8\r\n"
                                b"250-8BITMIME\r\n250 AUTH PLAIN XOAUTH2\r\n"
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
                        mail_options.append(value)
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
                        await send(f"250 Message queued {credential}\r\n".encode())
                    case b"QUIT":
                        await send(b"221 Closing connection\r\n")
                        break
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
        assert isinstance(result.message_id, str)
        if result.response != "250 Message queued [REDACTED]":
            raise AssertionError(
                "SMTP acceptance reply did not preserve status and redact authentication material"
            )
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
        international = "lähte@example.test"
        utf8_result = await client.send_mail(
            SmtpMessage(mailbox, international, "International fixture", text="Example")
        )
        assert utf8_result.accepted == (international,)
        assert b"SMTPUTF8 BODY=8BITMIME" in mail_options[-1]
        assert f"To: {international}".encode() in delivered[-1]
        await client.disconnect()
        await client.disconnect()
        with pytest.raises(SmtpError, match="disconnected"):
            await client.verify()

        node = shutil.which("node")
        fixture = os.getenv("MOLECULE_TEST_SMTP_JS_DIR")
        if node and fixture and Path(fixture, "dist/index.js").is_file():
            previously_verified = len(verified)
            original = await _original_smtp(
                node, fixture, tmp_path / "loopback.crt", port, mailbox, credential,
                secure, require_tls,
            )
            assert original == {
                "accepted": list(result.accepted),
                "rejected": list(result.rejected),
                "response": result.response,
                "disconnected": "disconnected",
                "authError": ["auth-failed", 535],
            }
            assert verified[previously_verified:] == [True, True, False]
            original_message = BytesParser(policy=policy.default).parsebytes(delivered[-1])
            assert original_message["Subject"] == mime["Subject"]
            assert original_message["Bcc"] is None
            assert original_message.get_all("X-Service-Test") == ["one", "two"]
            assert original_message.get_body(preferencelist=("plain",)).get_content().strip() == ".A dot-stuffed line"
            assert next(original_message.iter_attachments()).get_payload(decode=True) == b"Sample attachment"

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


async def _original_smtp(node, fixture, ca_path, port, mailbox, credential, secure, require_tls):
    script = r"""
        import { readFileSync } from 'node:fs';
        import { connectSmtp } from './dist/index.js';
        const { port, mailbox, credential, secure, requireTLS } = JSON.parse(readFileSync(0, 'utf8'));
        const auth = secure ? {user: mailbox, pass: credential} : {user: mailbox, accessToken: credential};
        const client = await connectSmtp({host: '127.0.0.1', port, secure, requireTLS, auth});
        await client.verify();
        const { accepted, rejected, response } = await client.sendMail({
          from: mailbox,
          to: ['recipient@example.test', 'rejected@example.test'],
          bcc: 'blind@example.test',
          subject: 'Fixture message',
          text: '.A dot-stuffed line',
          attachments: [{filename: 'sample.txt', content: Buffer.from('Sample attachment')}],
          headers: {'X-Service-Test': ['one', 'two']},
        });
        await client.disconnect();
        await client.disconnect();
        let disconnected;
        try { await client.verify(); }
        catch (error) { disconnected = error.code; }
        const wrongAuth = secure ? {user: mailbox, pass: 'incorrect'} : {user: mailbox, accessToken: 'incorrect'};
        const wrong = await connectSmtp({host: '127.0.0.1', port, secure, requireTLS, auth: wrongAuth});
        let authError;
        try { await wrong.verify(); }
        catch (error) {
          if (error.message.includes(credential)) throw Error('SMTP returned an authentication credential');
          authError = [error.code, error.responseCode];
        } finally {
          await wrong.disconnect();
        }
        process.stdout.write(JSON.stringify({accepted, rejected, response, disconnected, authError}));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, cwd=fixture,
        env={"NODE_EXTRA_CA_CERTS": str(ca_path)},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"port": port, "mailbox": mailbox, "credential": credential,
                          "secure": secure, "requireTLS": require_tls}).encode()
    output, diagnostics = await asyncio.wait_for(child.communicate(payload), 20)
    assert child.returncode == 0, "The original SMTP client did not complete"
    assert credential.encode() not in output + diagnostics
    return json.loads(output)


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


@pytest.mark.parametrize("greet", [True, False])
async def test_smtp_preserves_greeting_status_and_distinguishes_timeouts(greet):
    async def relay(reader, writer):
        try:
            if greet:
                writer.write(b"421 Fixture server unavailable\r\n")
                await writer.drain()
            await reader.read()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(relay, "127.0.0.1", 0)
    async with server:
        client = await connect_smtp(
            SmtpConfig(
                "127.0.0.1", server.sockets[0].getsockname()[1], greeting_timeout_ms=100
            )
        )
        with pytest.raises(SmtpError) as error:
            await client.verify()
        expected = ("connection-failed", 421) if greet else ("timeout", None)
        assert (error.value.code, error.value.response_code) == expected


async def test_smtp_mailpit_round_trip():
    """Submit and inspect a MIME message on a dedicated local Mailpit instance."""
    api = os.getenv("MAILPIT_HTTP_URL")
    host = os.getenv("MAILPIT_SMTP_HOST")
    port = os.getenv("MAILPIT_SMTP_PORT")
    if not (api and host and port):
        pytest.skip("A local Mailpit SMTP and HTTP endpoint is required")
    assert host in {"127.0.0.1", "::1", "localhost"}
    assert urlsplit(api).hostname in {"127.0.0.1", "::1", "localhost"}

    label = f"py-{uuid4().hex}"
    recipient = f"{label}@example.test"
    smtp = await connect_smtp(SmtpConfig(host=host, port=int(port)))
    async with httpx.AsyncClient(base_url=api, timeout=10, trust_env=False) as mailpit:
        captured = None
        try:
            await smtp.verify()
            result = await smtp.send_mail(
                SmtpMessage(
                    sender="python@example.test",
                    to=recipient,
                    subject=label,
                    text="Python SMTP integration fixture",
                    attachments=(SmtpAttachment(filename="fixture.txt", content=b"py-mail"),),
                )
            )
            assert result.accepted == (recipient,)
            assert result.rejected == ()
            response = await mailpit.get("/api/v1/messages")
            assert response.status_code == 200
            captured = next(
                item["ID"] for item in response.json()["messages"] if item["Subject"] == label
            )
            source = await mailpit.get(f"/api/v1/message/{captured}/raw")
            assert source.status_code == 200
            parsed = BytesParser(policy=policy.default).parsebytes(source.content)
            assert parsed["To"] == recipient
            assert parsed["Subject"] == label
            assert parsed.get_body().get_content().strip() == "Python SMTP integration fixture"
            attachment, = parsed.iter_attachments()
            assert attachment.get_filename() == "fixture.txt"
            assert attachment.get_payload(decode=True) == b"py-mail"
        finally:
            await smtp.disconnect()
            if captured is not None:
                deleted = await mailpit.request(
                    "DELETE", "/api/v1/messages", json={"ids": [captured]}
                )
                assert deleted.status_code in {200, 204}
                assert (await mailpit.get(f"/api/v1/message/{captured}")).status_code == 404
