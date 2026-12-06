"""Verify Resend message formatting and private HTTP errors with a local stub."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.resend import ResendEmail
from molecule_api.emails import Address, Attachment, EmailMessage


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
            self.wfile.write(
                json.dumps(
                    {"message": credential} if quota else {"id": "stub-delivery"}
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
    assert failure.value.code == "RATE_LIMITED" and failure.value.status == 429
    if credential in str(failure.value):
        pytest.fail("The vendor error leaked a credential")
    with pytest.raises(ValueError, match="one line"):
        await provider.send_mail(EmailMessage("", "demo@example.test", "Hello\r\nNext"))
    assert len(requests) == 1
    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    with pytest.raises(VendorError) as missing:
        await provider.send_mail(EmailMessage("", "demo@example.test", "Unconfigured"))
    assert missing.value.code == "MISSING_API_KEY"
