"""Inbound webhook verification, MIME normalization, and reply wire contracts."""

import hmac
import json
import os
import secrets
from base64 import b64encode
from datetime import UTC, datetime, timedelta
from email import policy
from email.message import EmailMessage as MimeMessage
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlencode

import httpx
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import NameOID

from molecule_api.bond import BondRegistry
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.email_wire import attachment_bytes, mime_envelope
from molecule_api.bonds.emails_inbound_agentmail import (
    AgentMailApiError,
    AgentMailInbound,
)
from molecule_api.bonds.emails_inbound_mailgun import MailgunInbound
from molecule_api.bonds.emails_inbound_ses import (
    SesInbound,
    build_sns_canonical_string,
    is_allowed_signing_cert_url,
)
from molecule_api.emails_inbound import InboundEmails
from molecule_api.emails import EmailSendResult
from molecule_api.http import ApiError

_NOW = 1800000000
_TOPIC = "arn:aws:sns:us-east-1:000000000000:MailFixture"
_CERT = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-example.pem"


async def test_mailgun_signature_form_fields_and_mime_reply():
    token = secrets.token_urlsafe(18)
    key = secrets.token_urlsafe(18)
    signature = hmac.digest(key.encode(), (str(_NOW) + token).encode(), "sha256").hex()
    form = {
        "timestamp": str(_NOW),
        "token": token,
        "signature": signature,
        "From": "Customer <customer@example.org>",
        "To": 'Intake <team@example.org>, "Support, Inc." <support@example.org>',
        "Subject": "Fixture question",
        "Cc": "copied@example.org",
        "Message-Id": "<fixture@example.org>",
        "In-Reply-To": "<first@example.org>",
        "References": "<first@example.org> <middle@example.org>",
        "body-plain": "Original text",
        "body-html": "<p>Original text</p>",
        "message-headers": json.dumps(
            [
                ["Date", "Mon, 3 Jan 2027 10:00:00 +0000"],
                ["Received", "one"],
                ["Received", "two"],
            ]
        ),
        "attachment-count": "2",
        "attachment-1": json.dumps(
            {
                "content": "aGk=",
                "name": "hello.txt",
                "content-type": "text/plain",
                "size": 2,
            }
        ),
        "attachment-2": "broken-json",
    }
    bonds = BondRegistry()
    capture = EmailCapture()
    bonds.bond("email", capture)
    inbound = InboundEmails(bonds)
    inbound.set_provider(MailgunInbound(api_key=key, clock=lambda: _NOW, bonds=bonds))
    assert inbound.supports_reply()
    assert await inbound.verify_signature({}, urlencode(form))
    assert not await inbound.verify_signature(
        {}, urlencode({**form, "timestamp": str(_NOW - 301)})
    )
    assert not await inbound.verify_signature(
        {}, urlencode({**form, "token": "changed"})
    )
    email = await inbound.parse_webhook_payload({}, urlencode(form).encode())
    assert email["receivedAt"] == datetime.fromtimestamp(_NOW, UTC)
    assert email["to"] == [
        "Intake <team@example.org>",
        '"Support, Inc." <support@example.org>',
    ]
    assert email["headers"]["received"] == ["one", "two"]
    assert email["inReplyTo"] == "first@example.org" and email["references"] == [
        "first@example.org",
        "middle@example.org",
    ]
    assert email["attachments"] == [
        {
            "name": "hello.txt",
            "contentType": "text/plain",
            "contentBase64": "aGk=",
            "sizeBytes": 2,
        }
    ]
    assert (
        await inbound.reply_to(
            email,
            {
                "htmlBody": "<p>Reply</p>",
                "attachments": email["attachments"],
                "headers": {"X-Workflow": "inbound"},
            },
        )
    )["id"].startswith("captured-")
    message = capture.messages[-1]
    assert message.subject == "Re: Fixture question"
    raw = mime_envelope(message, use_crlf=True).content
    parsed = BytesParser(policy=policy.default).parsebytes(raw)
    assert (
        parsed["In-Reply-To"] == "<fixture@example.org>"
        and parsed["X-Workflow"] == "inbound"
    )
    assert (
        str(parsed["References"])
        == "<first@example.org> <middle@example.org> <fixture@example.org>"
    )
    assert next(parsed.iter_attachments()).get_payload(decode=True) == b"hi"
    fallback = {key: value for key, value in form.items() if key != "Message-Id"}
    assert (await inbound.parse_webhook_payload({}, fallback))["id"] == (
        await inbound.parse_webhook_payload({}, fallback)
    )["id"]


@pytest.fixture
def agentmail_api():
    key = secrets.token_urlsafe(18)
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def dispatch(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            calls.append(
                (
                    self.command,
                    self.path,
                    bool(self.headers.get("Authorization")),
                    json.loads(raw) if raw else None,
                )
            )
            root = "/v0/inboxes/inbox-fixture/messages/%3Cagent%40example.org%3E"
            if self.path == "/attachment" and not self.headers.get("Authorization"):
                status, body = 200, b"fixture attachment\x00"
            elif self.headers.get("Authorization") != "Bearer " + key:
                status, body = 401, b"{}"
            elif self.path == root:
                status, body = (
                    200,
                    json.dumps(
                        {
                            "from": "author@example.org",
                            "to": ["team@example.org"],
                            "text": "Hydrated",
                            "headers": {
                                "X-Received": "yes",
                                "x-received": ["forwarded", 5],
                            },
                            "references": ["<prior@example.org>"],
                        }
                    ).encode(),
                )
            elif self.path == root + "/attachments/file-1":
                status, body = (
                    200,
                    json.dumps(
                        {
                            "download_url": f"http://127.0.0.1:{self.server.server_port}/attachment"
                        }
                    ).encode(),
                )
            elif self.path == root + "/reply":
                status, body = 200, b'{"message_id":"agent-reply"}'
            elif self.path == "/limited":
                status, body = (
                    429,
                    json.dumps(
                        {
                            "code": "rate_limit_exceeded",
                            "name": "RateLimitError",
                            "message": key,
                        }
                    ).encode(),
                )
            else:
                status, body = 404, b"{}"
            self.send_response(status)
            if status == 429:
                self.send_header("Retry-After", "17")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = dispatch

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, calls
        finally:
            server.shutdown()
            thread.join()


async def test_agentmail_signature_hydration_and_reply(
    agentmail_api, run_original_provider
):
    url, key, calls = agentmail_api
    secret = secrets.token_bytes(32)
    async with httpx.AsyncClient() as attachment_transport:

        async def attachment(address):
            assert address == url + "/attachment"
            return (await attachment_transport.get(address)).content

        provider = AgentMailInbound(
            base_url=url,
            api_key=key,
            webhook_secret="whsec_" + b64encode(secret).decode(),
            clock=lambda: _NOW,
            attachment_fetch=attachment,
        )
        try:
            body = json.dumps(
                {
                    "event_type": "message.received",
                    "message": {
                        "inbox_id": "inbox-fixture",
                        "message_id": "<agent@example.org>",
                        "timestamp": "2027-01-01T12:00:00Z",
                        "subject": "Fixture",
                        "attachments": [
                            {
                                "attachment_id": "file-1",
                                "filename": "book.txt",
                                "content_type": "text/plain",
                                "content_id": "book",
                            }
                        ],
                    },
                }
            ).encode()
            signed = b64encode(
                hmac.digest(secret, f"event-fixture.{_NOW}.".encode() + body, "sha256")
            ).decode()
            headers = {
                "Webhook-Id": "event-fixture",
                "Webhook-Timestamp": str(_NOW),
                "Webhook-Signature": "v1," + signed,
            }
            assert await provider.verify_signature(headers, body)
            assert not await provider.verify_signature(headers, body + b" ")
            assert not await provider.verify_signature(
                {**headers, "Webhook-Timestamp": str(_NOW - 303)}, body
            )
            email = await provider.parse_webhook_payload(headers, body)
            assert (
                email["messageId"] == "agent@example.org"
                and email["textBody"] == "Hydrated"
            )
            assert email["headers"] == {"x-received": ["yes", "forwarded"]} and email[
                "references"
            ] == ["prior@example.org"]
            assert (
                email["attachments"][0]["contentBase64"]
                == b64encode(b"fixture attachment\x00").decode()
            )
            assert calls[-1] == ("GET", "/attachment", False, None)
            reply = {"textBody": "reply", "attachments": email["attachments"]}
            receipt = await provider.reply_to(email, reply)
            assert receipt == {"id": "agent-reply"}
            assert calls[-1][3]["attachments"][0]["content_disposition"] == "inline"
            assert calls[-1][3]["to"] == "author@example.org"
            with pytest.raises(AgentMailApiError) as failure:
                await provider.request("GET", "/limited")
            if key in str(failure.value):
                raise AssertionError("An AgentMail failure exposed its credential")
            error = failure.value
            limited = [
                error.status_code,
                error.vendor_code,
                error.error_name,
                error.retry_after_seconds,
            ]
            assert limited == [429, "rate_limit_exceeded", "RateLimitError", 17]

            if fixture := os.getenv("MOLECULE_TEST_MAIL_JS_DIR"):
                native_calls = calls.copy()
                original = await run_original_provider(
                    "bonds/emails-inbound/agentmail",
                    """
                    process.env.AGENTMAIL_BASE_URL = data.url;
                    process.env.AGENTMAIL_API_KEY = data.key;
                    process.env.AGENTMAIL_WEBHOOK_SECRET = data.secret;
                    Date.now = () => data.now * 1000;
                    const headers = data.headers;
                    const body = Buffer.from(data.body, 'base64');
                    const signatures = [
                      await provider.verifySignature(headers, body),
                      await provider.verifySignature(headers, Buffer.concat([body, Buffer.from(' ')])),
                      await provider.verifySignature({...headers, 'Webhook-Timestamp': String(data.now - 303)}, body),
                    ];
                    const email = await provider.parseWebhookPayload(headers, body);
                    const receipt = await provider.replyTo(email, {...data.reply, attachments: email.attachments});
                    let limited;
                    try { await provider.agentMailRequest('GET', '/limited'); }
                    catch (error) { limited = [error.statusCode, error.code, error.errorName, error.retryAfterSeconds]; }
                    delete process.env.AGENTMAIL_WEBHOOK_SECRET;
                    let missing;
                    try { await provider.verifySignature(headers, body); }
                    catch (error) { missing = [error.statusCode, error.errorKey]; }
                    console.log(JSON.stringify({signatures, email, receipt, limited, missing}));
                    """,
                    {
                        "url": url,
                        "key": key,
                        "secret": "whsec_" + b64encode(secret).decode(),
                        "now": _NOW,
                        "headers": headers,
                        "body": b64encode(body).decode(),
                        "reply": {"textBody": reply["textBody"]},
                    },
                    fixtures=(fixture,),
                )
                assert original["signatures"] == [True, False, False]
                assert original["email"] == {
                    **email,
                    "receivedAt": email["receivedAt"]
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z"),
                }
                assert original["receipt"] == receipt
                assert original["limited"] == limited
                unconfigured = AgentMailInbound(webhook_secret="")
                try:
                    with pytest.raises(ApiError) as missing:
                        await unconfigured.verify_signature({}, b"")
                    assert [missing.value.status, missing.value.key] == original[
                        "missing"
                    ]
                finally:
                    await unconfigured.close()
                assert calls == native_calls * 2
        finally:
            await provider.close()


async def test_ses_origin_pin_signature_raw_email_and_confirmation(
    run_original_provider,
):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Synthetic certificate")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    fetched = []

    async def certificate(url):
        fetched.append(url)
        return cert.public_bytes(serialization.Encoding.PEM)

    def envelope(message, kind="Notification", version="2"):
        data = {
            "Type": kind,
            "MessageId": "sns-message",
            "Message": json.dumps(message),
            "Timestamp": "2027-02-03T00:00:00Z",
            "TopicArn": _TOPIC,
            "SigningCertURL": _CERT,
            "SignatureVersion": version,
        }
        if kind == "SubscriptionConfirmation":
            data.update(
                SubscribeURL="https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription",
                Token="fixture",
            )
        algorithm = hashes.SHA256() if version == "2" else hashes.SHA1()
        data["Signature"] = b64encode(
            key.sign(
                build_sns_canonical_string(data).encode(), padding.PKCS1v15(), algorithm
            )
        ).decode()
        return data

    outbound = []

    class Transport:
        async def send_mail(self, message):
            outbound.append(message)
            return EmailSendResult((), message_id="ses-reply-fixture")

    bonds = BondRegistry()
    bonds.bond("email", Transport())
    provider = SesInbound(topic_arn=_TOPIC, fetch_certificate=certificate, bonds=bonds)
    try:
        mime = MimeMessage()
        mime["From"] = "Sender <sender@example.org>"
        mime["To"] = "Team <team@example.org>"
        mime["Message-ID"] = "<mime@example.org>"
        mime["Subject"] = "SES fixture"
        mime["References"] = "<root@example.org>"
        mime.set_content("Plain")
        mime.add_alternative("<p>Rich</p>", subtype="html")
        mime.add_attachment(
            b"attachment",
            maintype="application",
            subtype="octet-stream",
            filename="fixture.dat",
        )
        message = {
            "mail": {
                "messageId": "ses-generated-id",
                "timestamp": "2027-02-02T10:00:00Z",
            },
            "content": b64encode(mime.as_bytes()).decode(),
        }
        packet = envelope(message)
        assert is_allowed_signing_cert_url(_CERT)
        assert not is_allowed_signing_cert_url("https://example.org/certificate.pem")
        assert await provider.verify_signature({}, json.dumps(packet))
        assert fetched == [_CERT]
        assert await provider.verify_signature(
            {}, json.dumps(envelope(message, version="1"))
        )
        assert fetched == [_CERT]
        assert not await provider.verify_signature(
            {},
            json.dumps(
                {**packet, "TopicArn": "arn:aws:sns:us-east-1:111111111111:Different"}
            ),
        )
        assert not await provider.verify_signature(
            {}, json.dumps({**packet, "Message": "edited"})
        )
        result = await provider.parse_webhook_payload({}, packet)
        inbound = result
        assert (
            result["id"] == "ses-generated-id"
            and result["messageId"] == "mime@example.org"
        )
        assert result["from"] == '"Sender" <sender@example.org>' and result["to"] == [
            "team@example.org"
        ]
        assert (
            result["textBody"].strip() == "Plain"
            and result["htmlBody"].strip() == "<p>Rich</p>"
        )
        assert (
            result["attachments"][0]["contentBase64"]
            == b64encode(b"attachment").decode()
        )
        reply = {
            "textBody": "Follow up",
            "headers": {"X-Workflow": "inbound"},
            "attachments": inbound["attachments"],
        }
        receipt = await provider.reply_to(inbound, reply)
        assert receipt == {"id": "ses-reply-fixture"}
        assert len(outbound) == 1
        confirm = envelope({}, kind="SubscriptionConfirmation")
        assert await provider.verify_signature({}, json.dumps(confirm))
        assert (await provider.parse_webhook_payload({}, confirm))[
            "subject"
        ] == "__sns:SubscriptionConfirmation"
        sparse = envelope(
            {
                "mail": {
                    "messageId": "meta-only",
                    "timestamp": "2027-02-02T10:00:00Z",
                    "source": "sender@example.org",
                    "destination": ["team@example.org"],
                    "commonHeaders": {
                        "subject": "Metadata",
                        "messageId": "<meta@example.org>",
                    },
                }
            }
        )
        result = await provider.parse_webhook_payload({}, sparse)
        assert (
            result["subject"] == "Metadata"
            and result["messageId"] == "meta@example.org"
        )
        if fixture := os.getenv("MOLECULE_TEST_MAIL_JS_DIR"):
            original = await run_original_provider(
                "bonds/emails-inbound/ses",
                """
                process.env.AWS_SES_INBOUND_TOPIC_ARN = data.topic;
                const fetched = [];
                globalThis.fetch = async (url) => {
                  fetched.push(String(url));
                  if (String(url) !== data.certificateUrl) throw new Error('Unexpected fixture URL');
                  return new Response(data.certificate);
                };
                const verdicts = [];
                for (const packet of data.verification) {
                  verdicts.push(await provider.verifySignature({}, JSON.stringify(packet)));
                }
                const [packet, , confirm] = data.verification;
                const full = await provider.parseWebhookPayload({}, packet);
                const sparse = await provider.parseWebhookPayload({}, data.sparse);
                const confirmation = await provider.parseWebhookPayload({}, confirm);
                const {setTransport} = await import('@molecule/api-emails');
                let outgoing;
                setTransport({async sendMail(message) {
                  outgoing = {...message, attachments: message.attachments.map(item => ({
                    ...item, content: item.content.toString('base64'),
                  }))};
                  return {accepted: [], rejected: [], messageId: 'ses-reply-fixture'};
                }});
                const receipt = await provider.replyTo(full, {...data.reply, attachments: full.attachments});
                delete process.env.AWS_SES_INBOUND_TOPIC_ARN;
                let missing;
                try { await provider.verifySignature({}, JSON.stringify(packet)); }
                catch (error) { missing = [error.statusCode, error.errorKey]; }
                console.log(JSON.stringify({verdicts, fetched, full, sparse, confirmation,
                  canonical: provider.buildSnsCanonicalString(packet), outgoing, receipt, missing}));
                """,
                {
                    "topic": _TOPIC,
                    "certificateUrl": _CERT,
                    "certificate": cert.public_bytes(
                        serialization.Encoding.PEM
                    ).decode(),
                    "verification": [
                        packet,
                        envelope(message, version="1"),
                        confirm,
                        {
                            **packet,
                            "TopicArn": "arn:aws:sns:us-east-1:111111111111:Different",
                        },
                        {**packet, "Message": "edited"},
                    ],
                    "sparse": sparse,
                    "reply": {
                        "textBody": reply["textBody"],
                        "headers": reply["headers"],
                    },
                },
                fixtures=(fixture,),
            )
            assert original["verdicts"] == [True, True, True, False, False]
            assert original["fetched"] == fetched == [_CERT]
            assert original["canonical"] == build_sns_canonical_string(packet)
            assert original["receipt"] == receipt
            no_topic = SesInbound(topic_arn="", account_id="")
            try:
                with pytest.raises(ApiError) as missing:
                    await no_topic.verify_signature({}, json.dumps(packet))
                assert [missing.value.status, missing.value.key] == original["missing"]
            finally:
                await no_topic.close()
            message = outbound[0]
            assert original["outgoing"] == {
                "from": message.sender,
                "to": message.to,
                "subject": message.subject,
                "text": message.text,
                "headers": message.headers,
                "attachments": [
                    {
                        "filename": item.filename,
                        "contentType": item.content_type,
                        "content": b64encode(attachment_bytes(item)).decode(),
                    }
                    for item in message.attachments
                ],
            }
            for source, native in (
                ("full", inbound),
                ("sparse", result),
                ("confirmation", await provider.parse_webhook_payload({}, confirm)),
            ):
                assert original[source] == {
                    **native,
                    "receivedAt": native["receivedAt"]
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z"),
                }
    finally:
        await provider.close()
