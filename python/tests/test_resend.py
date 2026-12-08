"""Verify Resend message formatting and private HTTP errors with a local stub."""

import asyncio
import json
import os
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.resend import ResendApiError, ResendEmail
from molecule_api.emails import Address, Attachment, EmailMessage
from molecule_api.http import ApiError


@pytest.fixture
def resend(monkeypatch):
    credential = uuid4().hex
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            authenticated = self.headers.get("Authorization") == f"Bearer {credential}"
            if self.path != "/emails" or not authenticated:
                self.send_error(403)
                return
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(data)
            quota = data["subject"] == "Quota"
            self.send_response(429 if quota else 201)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if data["subject"] == "No JSON":
                self.wfile.write(b"accepted")
                return
            self.wfile.write(
                json.dumps(
                    {"message": credential, "name": "daily_quota_exceeded"}
                    if quota
                    else {"id": "stub-delivery"}
                ).encode()
            )

        def log_message(self, _format, *args):
            # Keep request diagnostics out of tests for authenticated vendor endpoints.
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            monkeypatch.setenv(
                "RESEND_BASE_URL", f"http://127.0.0.1:{server.server_port}"
            )
            monkeypatch.setenv("RESEND_FROM", "noreply@example.test")
            provider = ResendEmail()
            monkeypatch.setenv("RESEND_API_KEY", credential)
            yield provider, requests, credential
        finally:
            server.shutdown()
            worker.join()


async def test_resend_wire_message_and_delivery_receipt(resend):
    provider, requests, _ = resend
    sent = await provider.send_mail(
        EmailMessage(
            "",
            [Address("demo@example.test", "Doe, Jane"), "person@example.test"],
            "Welcome",
            text="Hello",
            html="<b>Hello</b>",
            cc="cc@example.test",
            bcc="bcc@example.test",
            reply_to="reply@example.test",
            attachments=(Attachment("hello.txt", b"Hi", "text/plain", cid="hello"),),
        )
    )
    assert sent.accepted == ("demo@example.test", "person@example.test")
    assert sent.message_id == "stub-delivery" and sent.response == "201"
    assert requests == [
        {
            "from": "noreply@example.test",
            "to": ['"Doe, Jane" <demo@example.test>', "person@example.test"],
            "subject": "Welcome",
            "text": "Hello",
            "html": "<b>Hello</b>",
            "cc": ["cc@example.test"],
            "bcc": ["bcc@example.test"],
            "reply_to": "reply@example.test",
            "attachments": [
                {
                    "filename": "hello.txt",
                    "content": "SGk=",
                    "content_type": "text/plain",
                    "content_id": "hello",
                }
            ],
        }
    ]


async def test_resend_private_errors_and_line_validation(resend, monkeypatch):
    provider, requests, credential = resend
    with pytest.raises(VendorError) as failure:
        await provider.send_mail(EmailMessage("", "demo@example.test", "Quota"))
    assert isinstance(failure.value, ResendApiError)
    assert failure.value.code == "RATE_LIMITED" and failure.value.status == 429
    assert failure.value.vendor_code == "daily_quota_exceeded"
    if credential in str(failure.value):
        pytest.fail("The vendor error leaked a credential")
    with pytest.raises(ValueError, match="one line"):
        await provider.send_mail(EmailMessage("", "demo@example.test", "Hello\r\nNext"))
    assert len(requests) == 1
    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    with pytest.raises(ApiError) as missing:
        await provider.send_mail(EmailMessage("", "demo@example.test", "Unconfigured"))
    assert (missing.value.status, missing.value.key) == (503, "config.notConfigured")
    assert "RESEND_API_KEY" in str(missing.value)


async def test_resend_preserves_wire_names_encodings_and_success_without_json(
    resend, monkeypatch
):
    provider, requests, _ = resend
    source = EmailMessage(
        Address("sender@example.test", "Group+Operations"),
        Address("recipient@example.test", "Élodie"),
        "No JSON",
        attachments=(
            Attachment("base64url.dat", "_w", encoding="base64url"),
            Attachment("hex.dat", "416G", encoding="hex"),
            Attachment("latin1.dat", "漢", encoding="latin1"),
        ),
    )
    result = await provider.send_mail(source)
    assert result.message_id is None and result.response == "201"
    assert requests[0]["from"] == "Group+Operations <sender@example.test>"
    assert requests[0]["to"] == ['"Élodie" <recipient@example.test>']
    assert requests[0]["attachments"] == [
        {"filename": "base64url.dat", "content": "/w=="},
        {"filename": "hex.dat", "content": "QQ=="},
        {"filename": "latin1.dat", "content": "Ig=="},
    ]
    response = await provider.get_client().send(requests[0])
    assert response == {"status": 201}
    with pytest.raises(ValueError, match="one line"):
        await provider.get_client().send({**requests[0], "bcc": ["first\nsecond"]})
    assert len(requests) == 2
    monkeypatch.delenv("RESEND_FROM", raising=False)
    with pytest.raises(ApiError) as missing_sender:
        await provider.send_mail(
            EmailMessage("", "recipient@example.test", "Unconfigured")
        )
    assert missing_sender.value.key == "config.notConfigured"
    assert "RESEND_FROM" in str(missing_sender.value)


async def test_resend_matches_the_published_provider(resend):
    source_dir = os.getenv("MOLECULE_TEST_RESEND_JS_DIR")
    if not source_dir:
        pytest.skip("The pinned Resend package is required for differential checks")
    provider, requests, _ = resend
    original = await asyncio.to_thread(
        subprocess.run,
        [
            "node",
            "--input-type=module",
            "-e",
            """
            import {Readable} from 'node:stream';
            import {sendMail} from '@molecule/api-emails-resend';
            const sent = await sendMail({
                from: {address: 'sender@example.test', name: 'Group+Operations'},
                to: {address: 'recipient@example.test', name: 'Élodie'},
                subject: 'Wire comparison', text: 'Example',
                cc: 'copy@example.test', bcc: 'private@example.test',
                replyTo: 'replies@example.test',
                attachments: [
                    {filename: 'base64url.dat', content: '_w', encoding: 'base64url'},
                    {filename: 'hex.dat', content: '416G', encoding: 'hex'},
                    {filename: 'latin1.dat', content: '漢', encoding: 'latin1'},
                ],
            });
            let error;
            try {
                await sendMail({from: '', to: 'recipient@example.test', subject: 'Quota'});
            } catch (failure) {
                error = [failure.status, failure.code];
            }
            let streamError;
            try {
                await sendMail({from: '', to: 'recipient@example.test', subject: 'Stream',
                    attachments: [{filename: 'stream.txt', content: Readable.from(['example'])}]});
            } catch (failure) {
                streamError = failure.message;
            }
            console.log(JSON.stringify({sent, error, streamError}));
            """,
        ],
        cwd=source_dir,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        timeout=15,
        check=True,
        env={
            name: os.environ[name]
            for name in ("PATH", "RESEND_API_KEY", "RESEND_BASE_URL", "RESEND_FROM")
        },
    )
    expected = json.loads(original.stdout)
    actual = await provider.send_mail(
        EmailMessage(
            Address("sender@example.test", "Group+Operations"),
            Address("recipient@example.test", "Élodie"),
            "Wire comparison",
            text="Example",
            cc="copy@example.test",
            bcc="private@example.test",
            reply_to="replies@example.test",
            attachments=(
                Attachment("base64url.dat", "_w", encoding="base64url"),
                Attachment("hex.dat", "416G", encoding="hex"),
                Attachment("latin1.dat", "漢", encoding="latin1"),
            ),
        )
    )
    assert {
        "accepted": list(actual.accepted),
        "rejected": list(actual.rejected),
        "messageId": actual.message_id,
        "response": actual.response,
    } == expected["sent"]
    with pytest.raises(ResendApiError) as failure:
        await provider.send_mail(EmailMessage("", "recipient@example.test", "Quota"))
    assert [failure.value.status, failure.value.vendor_code] == expected["error"]
    with BytesIO(b"example") as stream:
        with pytest.raises(TypeError) as unsupported:
            await provider.send_mail(
                EmailMessage(
                    "",
                    "recipient@example.test",
                    "Stream",
                    attachments=(Attachment("stream.txt", stream),),
                )
            )
        assert str(unsupported.value) == expected["streamError"]
        assert stream.tell() == 0
    assert len(requests) == 4 and requests[:2] == requests[2:]
