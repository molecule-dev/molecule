"""Verify vendor mail wire formats and local sendmail envelope handling."""

import asyncio
import json
import logging
import os
import shutil
import subprocess
import sys
from base64 import b64decode, b64encode
from dataclasses import dataclass, field, replace
from email import policy
from email.parser import BytesParser
from email.utils import getaddresses
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.analytics import Analytics
from molecule_api.bond import BondRegistry
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.mailgun_email import MailgunEmail
from molecule_api.bonds.sendgrid_email import SendGridEmail
from molecule_api.bonds.sendmail_email import SendmailEmail
from molecule_api.default_bonds import NoopAnalytics
from molecule_api.emails import (
    Address,
    Attachment,
    EmailMessage,
    Emails,
    EmailSendResult,
)
from molecule_api.http import ApiError


@dataclass
class Request:
    path: str
    headers: dict[str, str] = field(repr=False)
    payload: bytes = field(repr=False)


@pytest.fixture
def mail_server(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    records, replies = [], []

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            payload = self.rfile.read(int(self.headers["Content-Length"]))
            records.append(
                Request(
                    self.path,
                    {key.lower(): value for key, value in self.headers.items()},
                    payload,
                )
            )
            status, headers, response = replies.pop(0) if replies else (400, {}, {})
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            if status != 204:
                self.wfile.write(json.dumps(response).encode())

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as stub:
        worker = Thread(
            target=stub.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield f"http://127.0.0.1:{stub.server_port}", records, replies
        finally:
            stub.shutdown()
            worker.join()


def _message():
    return EmailMessage(
        Address("sender@example.test", "Project, Inc."),
        [Address("recipient@example.test", "Recipient"), "another@example.test"],
        "Project notice",
        text="Plain text",
        html="<p>Rich text</p><img src='cid:cover'>",
        cc="copy@example.test",
        bcc="private@example.test",
        reply_to="reply@example.test",
        attachments=(
            Attachment("image.png", b"sample image", "image/png", cid="cover"),
            Attachment("notes.txt", "SGVsbG8=", "text/plain", encoding="base64"),
        ),
    )


_ORIGINAL_MESSAGE = """const message = {
  from: {address:'sender@example.test',name:'Project, Inc.'},
  to: [{address:'recipient@example.test',name:'Recipient'},'another@example.test'],
  subject: 'Project notice', text: 'Plain text', html: "<p>Rich text</p><img src='cid:cover'>",
  cc: 'copy@example.test', bcc: 'private@example.test', replyTo: 'reply@example.test',
  attachments: [
    {filename:'image.png',content:Buffer.from('sample image'),contentType:'image/png',cid:'cover'},
    {filename:'notes.txt',content:'SGVsbG8=',contentType:'text/plain',encoding:'base64'},
  ],
};"""


@pytest.fixture
def email_core_reference():
    node, oracle = shutil.which("node"), os.getenv("MOLECULE_TEST_EMAIL_JS_DIR")
    if node is None or not oracle:
        pytest.skip("The pinned email core is unavailable")
    package = Path(oracle) / "node_modules/@molecule/api-emails"
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import { Readable } from 'node:stream';
const core = await import(`${process.argv[1]}/dist/index.js`);
let missing;
try { core.getTransport(); } catch (error) { missing = error.message; }
const presentBefore = core.hasTransport();
let received;
const transport = { async sendMail(message) {
  const chunks = [];
  for await (const data of message.attachments[0].content) chunks.push(data);
  received = [message.subject, message.attachments[0].filename, Buffer.concat(chunks).toString(), message.subjectKey];
  return { accepted: ['reader@example.test'], rejected: [], messageId: 'fixture-receipt' };
}};
core.setTransport(transport);
const receipt = await core.sendMail({
  from: 'sender@example.test', to: 'reader@example.test', subject: 'Notice', subjectKey: 'mail.notice',
  attachments: [{ filename: 'notes.txt', content: Readable.from([Buffer.from('first '), Buffer.from('second')]) }],
});
console.log(JSON.stringify({ missing, presentBefore, presentAfter: core.hasTransport(), receipt, received }));
""",
            package.as_uri(),
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    return json.loads(result.stdout)


async def test_email_core_matches_scoped_transport_and_stream_contract(
    email_core_reference,
):
    emails = Emails(BondRegistry())
    assert emails.has_transport() == email_core_reference["presentBefore"]
    with pytest.raises(LookupError) as missing:
        emails.get_transport()
    assert str(missing.value) == email_core_reference["missing"]

    async def chunks():
        yield b"first "
        yield b"second"

    message = EmailMessage(
        "sender@example.test",
        "reader@example.test",
        "Notice",
        attachments=(Attachment("notes.txt", chunks()),),
        subject_key="mail.notice",
    )

    class Transport:
        async def send_mail(self, outgoing):
            assert outgoing is message
            payload = b"".join([part async for part in outgoing.attachments[0].content])
            assert [
                outgoing.subject,
                outgoing.attachments[0].filename,
                payload.decode(),
                outgoing.subject_key,
            ] == email_core_reference["received"]
            return EmailSendResult(
                ("reader@example.test",), message_id="fixture-receipt"
            )

    transport = Transport()
    emails.set_transport(transport)
    assert emails.has_transport() == email_core_reference["presentAfter"]
    assert emails.get_transport() is transport
    assert not Emails(BondRegistry()).has_transport()
    receipt = await emails.send_mail(message)
    assert {
        "accepted": list(receipt.accepted),
        "rejected": list(receipt.rejected),
        "messageId": receipt.message_id,
    } == email_core_reference["receipt"]


async def test_email_capture_materializes_streams_before_forwarding(mail_server):
    base, records, replies = mail_server
    replies.append((202, {"X-Message-Id": "fixture"}, {}))

    async def chunks():
        yield b"part one "
        yield b"part two"

    provider = SendGridEmail(api_key=uuid4().hex, base_url=base)
    capture = EmailCapture(provider)
    expected = [b"streamed file", b"part one part two"]
    try:
        with BytesIO(expected[0]) as stream:
            await capture.send_mail(
                replace(
                    _message(),
                    attachments=(
                        Attachment("file.txt", stream),
                        Attachment("chunks.txt", chunks()),
                    ),
                )
            )
            assert not stream.closed
        outgoing = json.loads(records[-1].payload)
        assert [
            b64decode(item["content"]) for item in outgoing["attachments"]
        ] == expected
        assert [item.content for item in capture.messages[-1].attachments] == expected
    finally:
        await provider.close()


async def test_sendgrid_sandbox_personalizations_and_receipt(
    mail_server, caplog, monkeypatch
):
    base, records, replies = mail_server
    private = uuid4().hex
    monkeypatch.delenv("SENDGRID_API_KEY", raising=False)
    provider = SendGridEmail(base_url=base, test_mode=True)
    try:
        with pytest.raises(ApiError, match="SENDGRID_API_KEY") as missing:
            await provider.send_mail(_message())
        assert missing.value.status == 503
        monkeypatch.setenv("SENDGRID_API_KEY", private)
        replies.append((202, {"X-Message-Id": "queued-receipt"}, {}))
        result = await provider.send_mail(_message())
        assert result.message_id == "queued-receipt" and result.response == "202"
        assert result.accepted == ("recipient@example.test", "another@example.test")
        record = records[0]
        assert record.path == "/v3/mail/send"
        if record.headers.get("authorization") != f"Bearer {private}":
            raise AssertionError("SendGrid did not send the expected authorization")
        payload = json.loads(record.payload)
        assert payload["mail_settings"] == {"sandbox_mode": {"enable": True}}
        assert payload["reply_to"] == {"email": "reply@example.test"}
        assert payload["personalizations"][0]["bcc"] == [
            {"email": "private@example.test"}
        ]
        assert [part["type"] for part in payload["content"]] == [
            "text/plain",
            "text/html",
        ]
        assert payload["attachments"][0]["content_id"] == "cover"
        assert b64decode(payload["attachments"][1]["content"]) == b"Hello"
        replies.append((429, {}, {"error": private}))
        with pytest.raises(RuntimeError, match="HTTP 429") as error:
            await provider.send_mail(_message())
        with pytest.raises(ValueError, match="one line"):
            await provider.send_mail(
                replace(_message(), subject="attempt\nInjected header")
            )
        if private in caplog.text or private in str(error.value):
            raise AssertionError("The SendGrid failure exposed a private credential")
        assert len(records) == 2
    finally:
        await provider.close()


async def test_sendgrid_matches_original_sdk_requests(
    mail_server, run_original_provider
):
    node_dependencies = os.getenv("MOLECULE_TEST_MAIL_JS_DIR")
    if not node_dependencies:
        pytest.skip("The pinned SendGrid SDK fixture is required")
    base, records, replies = mail_server
    credential = f"SG.{uuid4().hex}.{uuid4().hex}"
    replies.extend([(202, {"X-Message-Id": "sdk-receipt"}, {})] * 4)
    original = await run_original_provider(
        "bonds/emails/sendgrid",
        _ORIGINAL_MESSAGE
        + """
        process.env.SENDGRID_BASE_URL = data.base;
        process.env.SENDGRID_API_KEY = data.credential;
        process.env.SENDGRID_TEST_MODE = 'true';
        const receipt = await provider.sendMail(message);
        const [raw] = await provider.getClient().send({
          from: 'sender@example.test', templateId: 'd-fixture',
          personalizations: [{to: ['recipient@example.test'], dynamicTemplateData: {name: 'José'}}],
        });
        let streamError;
        try {
          const {Readable} = await import('node:stream');
          await provider.sendMail({...message, attachments:[{filename:'file.txt', content:Readable.from(['sample'])}]});
        } catch (error) {
          streamError = error.message;
        }
        console.log(JSON.stringify({receipt, status: raw.statusCode, id: raw.headers['x-message-id'], streamError}));
        """,
        {"base": base, "credential": credential},
        fixtures=(node_dependencies,),
    )
    transport = SendGridEmail(base_url=base, api_key=credential, test_mode=True)
    try:
        result = await transport.send_mail(_message())
        assert original["receipt"] == {
            "accepted": list(result.accepted),
            "rejected": list(result.rejected),
            "messageId": result.message_id,
            "response": result.response,
        }
        dynamic_template = {
            "from": {"email": "sender@example.test"},
            "template_id": "d-fixture",
            "personalizations": [
                {
                    "to": [{"email": "recipient@example.test"}],
                    "dynamic_template_data": {"name": "José"},
                }
            ],
        }
        raw = await transport.get_client().send(dynamic_template)
        assert (raw.status_code, raw.headers["x-message-id"]) == (
            original["status"],
            original["id"],
        )
        with BytesIO(b"sample") as stream:
            with pytest.raises(TypeError) as unsupported:
                await transport.send_mail(
                    replace(
                        _message(),
                        attachments=(Attachment("file.txt", stream),),
                    )
                )
            assert str(unsupported.value) == original["streamError"]
            assert stream.tell() == 0
        node, node_raw, native, native_raw = records
        assert all(record.path == "/v3/mail/send" for record in records)
        if any(
            record.headers.get("authorization") != f"Bearer {credential}"
            for record in records
        ):
            raise AssertionError("A SendGrid client omitted the fixture credential")
        node_payload = json.loads(node.payload)
        # The pinned SDK preserves camelCase in attachment objects. The HTTP
        # schema names this field content_id.
        inline = node_payload["attachments"][0]
        inline["content_id"] = inline.pop("contentId")
        assert node_payload == json.loads(native.payload)
        assert (
            json.loads(node_raw.payload)
            == json.loads(native_raw.payload)
            == dynamic_template
        )
    finally:
        await transport.close()


async def test_mailgun_authenticated_multipart_and_sandbox_receipts(
    mail_server, caplog
):
    base, records, replies = mail_server
    private = uuid4().hex
    provider = MailgunEmail(
        api_host=base, api_key=private, domain="sandbox-01.mailgun.org"
    )
    try:
        replies.append((200, {}, {"id": "mailgun-receipt", "message": "Queued"}))
        result = await provider.send_mail(_message())
        assert (
            result.message_id == "mailgun-receipt"
            and result.accepted[-1] == "private@example.test"
        )
        record = records[0]
        assert record.path == "/v3/sandbox-01.mailgun.org/messages"
        if (
            record.headers.get("authorization")
            != "Basic " + b64encode(f"api:{private}".encode()).decode()
        ):
            raise AssertionError("Mailgun did not send the expected authorization")
        mime = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {record.headers['content-type']}\r\n\r\n".encode()
            + record.payload
        )
        parts = [
            (
                part.get_param("name", header="content-disposition"),
                part.get_payload(decode=True),
            )
            for part in mime.iter_parts()
        ]
        assert ("o:testmode", b"yes") in parts
        assert ("h:Reply-To", b"reply@example.test") in parts
        assert ("bcc", b"private@example.test") in parts
        assert ("inline", b"sample image") in parts and (
            "attachment",
            b"Hello",
        ) in parts
        replies.append((403, {}, {"message": "Sandbox recipient denied"}))
        assert (await provider.send_mail(_message())).response == "sandbox-test-mode"
        replies.append((400, {}, {"message": private}))
        with pytest.raises(RuntimeError, match="HTTP 400") as error:
            await provider.send_mail(_message())
        if private in caplog.text or private in str(error.value):
            raise AssertionError("The Mailgun failure exposed a private credential")
    finally:
        await provider.close()


async def test_mailgun_matches_original_sdk_requests(
    mail_server, run_original_provider, tmp_path
):
    node_dependencies = os.getenv("MOLECULE_TEST_MAIL_JS_DIR")
    if not node_dependencies:
        pytest.skip("The pinned Mailgun SDK fixture is required")
    base, records, replies = mail_server
    from molecule_api.bonds.handlebars_templating import HandlebarsTemplates

    template = tmp_path / "proof.hbs"
    template.write_text("<p>Thanks, {{name}}!</p>", encoding="utf-8")
    credential, domain = uuid4().hex, "sandbox-01.mailgun.org"
    replies.extend(
        [
            (200, {}, {"id": "mailgun-receipt", "message": "Queued"}),
            (403, {}, {"message": "Sandbox recipient denied"}),
            (200, {}, {"id": "mailgun-template", "message": "Queued"}),
            (200, {}, {"id": "mailgun-rendered", "message": "Queued"}),
        ]
        * 2
    )
    original = await run_original_provider(
        "bonds/emails/mailgun",
        _ORIGINAL_MESSAGE
        + """
        process.env.MAILGUN_API_HOST = data.base;
        process.env.MAILGUN_API_KEY = data.credential;
        process.env.MAILGUN_DOMAIN = data.domain;
        const typed = [await provider.sendMail(message), await provider.sendMail(message)];
        const raw = await provider.transport.sendMail({
          from: 'sender@example.test', to: 'recipient@example.test', subject: 'Template',
          template: 'fixture-template', 'o:tag': ['contract', 'receipt'], 'v:case': 'verification',
        });
        await provider.transport.sendMail({
          from: 'sender@example.test', to: 'recipient@example.test', subject: 'Rendered',
          template: {name: data.template, engine: 'handlebars', context: {name: 'John & Ann'}},
        });
        console.log(JSON.stringify({typed, raw}));
        """,
        {
            "base": base,
            "credential": credential,
            "domain": domain,
            "template": str(template),
        },
        fixtures=(node_dependencies,),
    )
    transport = MailgunEmail(api_host=base, api_key=credential, domain=domain)
    try:
        for expected in original["typed"]:
            result = await transport.send_mail(_message())
            assert list(result.accepted) == expected["accepted"]
            assert list(result.rejected) == expected["rejected"]
            assert result.response == expected["response"]
            if result.response == "sandbox-test-mode":
                for identifier in (result.message_id, expected["messageId"]):
                    assert identifier.startswith("<sandbox-") and identifier.endswith(
                        f"@{domain}>"
                    )
            else:
                assert result.message_id == expected["messageId"]
        raw = await transport.send_raw(
            EmailMessage("sender@example.test", "recipient@example.test", "Template"),
            options={
                "template": "fixture-template",
                "o:tag": ["contract", "receipt"],
                "v:case": "verification",
            },
        )
        assert (raw.status, raw.message_id, raw.message) == (
            original["raw"]["status"],
            original["raw"]["messageId"],
            original["raw"]["message"],
        )

        async def render(name, data):
            assert name == str(template)
            return await HandlebarsTemplates().render(
                template.read_text(encoding="utf-8"), data
            )

        rendered = await transport.send_raw(
            EmailMessage("sender@example.test", "recipient@example.test", "Rendered"),
            options={"template": str(template)},
            template_renderer=render,
            template_context={"name": "John & Ann"},
        )
        assert rendered.message_id == "mailgun-rendered"
    finally:
        await transport.close()

    authorization = "Basic " + b64encode(f"api:{credential}".encode()).decode()
    addresses = {"from", "to", "cc", "bcc", "h:Reply-To"}
    payloads = []
    for request in records:
        assert request.path == f"/v3/{domain}/messages"
        if request.headers.get("authorization") != authorization:
            raise AssertionError("A Mailgun client omitted the fixture credential")
        parsed = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {request.headers['content-type']}\r\n\r\n".encode()
            + request.payload
        )
        parts = {}
        for part in parsed.iter_parts():
            name = part.get_param("name", header="content-disposition")
            body = part.get_payload(decode=True)
            if name in addresses:
                parts.setdefault(name, []).extend(getaddresses([body.decode()]))
            else:
                parts.setdefault(name, []).append((part.get_filename(), body))
        payloads.append(parts)
    assert len(payloads) == 8
    assert payloads[0] == payloads[1] == payloads[4] == payloads[5]
    assert payloads[0]["inline"] == [("cover", b"sample image")]
    assert payloads[2] == payloads[6]
    assert payloads[2]["o:tag"] == [(None, b"contract"), (None, b"receipt")]
    assert "o:testmode" not in payloads[2]
    assert payloads[3] == payloads[7]
    assert payloads[3]["html"] == [(None, b"<p>Thanks, John &amp; Ann!</p>")]
    assert "template" not in payloads[3]


async def test_ses_v2_sends_signed_raw_mime_without_exposing_credentials(
    mail_server, caplog, monkeypatch
):
    pytest.importorskip("boto3")
    from molecule_api.bonds.ses_email import SESEmail

    base, records, replies = mail_server
    access, private, session = uuid4().hex, uuid4().hex, uuid4().hex
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", access)
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", private)
    monkeypatch.setenv("AWS_SESSION_TOKEN", session)
    monkeypatch.setenv("AWS_SES_REGION", "eu-west-1")
    monkeypatch.setenv("AWS_SES_ENDPOINT", base)
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    events = asyncio.Queue()

    class Recorder(NoopAnalytics):
        async def track(self, event):
            await events.put(event)

    analytics = Analytics(BondRegistry())
    analytics.set_provider(Recorder())
    provider = SESEmail(analytics=analytics)
    caplog.set_level(logging.DEBUG, logger="botocore")
    try:
        replies.append((200, {}, {"MessageId": "ses-receipt"}))
        receipt = await provider.send_mail(_message())
        assert receipt.message_id == "<ses-receipt@eu-west-1.amazonses.com>"
        assert receipt.response == "ses-receipt"
        assert receipt.accepted == (
            "recipient@example.test",
            "another@example.test",
            "copy@example.test",
            "private@example.test",
        )
        request = records[0]
        assert request.path == "/v2/email/outbound-emails"
        auth = request.headers.get("authorization", "")
        if (
            not auth.startswith(f"AWS4-HMAC-SHA256 Credential={access}/")
            or "/eu-west-1/ses/aws4_request" not in auth
            or request.headers.get("x-amz-security-token") != session
        ):
            raise AssertionError(
                "SES did not send the expected AWS signature or session header"
            )
        payload = json.loads(request.payload)
        assert payload["FromEmailAddress"] == '"Project, Inc." <sender@example.test>'
        assert payload["Destination"]["ToAddresses"] == list(receipt.accepted)
        message = BytesParser(policy=policy.default).parsebytes(
            b64decode(payload["Content"]["Raw"]["Data"])
        )
        assert message["Bcc"] is None and message["Cc"] == "copy@example.test"
        assert (
            message.get_body(preferencelist=("plain",)).get_content().strip()
            == "Plain text"
        )
        replies.append((400, {}, {"message": private}))
        with pytest.raises(RuntimeError, match="HTTP 400") as error:
            await provider.send_mail(_message())
        event = await asyncio.wait_for(events.get(), 2)
        assert event == {
            "name": "bond.failure",
            "properties": {
                "bond": "emails-ses",
                "operation": "send",
                "errorName": "SesHttp400",
            },
        }
        if any(
            value in caplog.text or value in str(error.value)
            for value in (access, private, session)
        ):
            raise AssertionError("The SES failure exposed AWS credentials")
    finally:
        await provider.close()


async def test_ses_signatures_recipients_mime_and_receipts_match_nodemailer(
    mail_server, monkeypatch, run_original_provider
):
    pytest.importorskip("boto3")
    fixture = os.getenv("MOLECULE_TEST_MAIL_JS_DIR")
    if not fixture:
        pytest.skip("The pinned TypeScript SES SDK and mailer fixture is required")
    from molecule_api.bonds.ses_email import SESEmail

    endpoint, records, replies = mail_server
    access, secret, session = (uuid4().hex for _ in range(3))
    credentials = {
        "AWS_ACCESS_KEY_ID": access,
        "AWS_SECRET_ACCESS_KEY": secret,
        "AWS_SESSION_TOKEN": session,
        "AWS_SES_REGION": "eu-west-1",
        "AWS_SES_ENDPOINT": endpoint,
        "AWS_EC2_METADATA_DISABLED": "true",
        "NO_PROXY": "127.0.0.1",
    }
    for name, value in credentials.items():
        monkeypatch.setenv(name, value)
    for _ in range(2):
        replies.extend(
            [(200, {}, {"MessageId": "same-receipt"}), (400, {}, {"message": secret})]
        )

    provider = SESEmail()
    try:
        accepted = await provider.send_mail(_message())
        with pytest.raises(RuntimeError) as delivery_error:
            await provider.send_mail(_message())
    finally:
        await provider.close()

    original = await run_original_provider(
        "bonds/emails/ses",
        _ORIGINAL_MESSAGE
        + """
            Object.assign(process.env, data);
            const receipt = await provider.sendMail(message);
            let error;
            try { await provider.sendMail(message); } catch (failure) { error = failure.message; }
            console.log(JSON.stringify({receipt, error}));
        """,
        credentials,
        fixtures=(fixture,),
    )
    material = json.dumps(original) + str(delivery_error.value)
    if any(value in material for value in (access, secret, session)):
        raise AssertionError("An SES result exposed AWS credentials")
    assert original == {
        "receipt": {
            "accepted": list(accepted.accepted),
            "rejected": list(accepted.rejected),
            "messageId": accepted.message_id,
            "response": accepted.response,
        },
        "error": str(delivery_error.value),
    }
    assert len(records) == 4
    for request in records:
        assert request.path == "/v2/email/outbound-emails"
        authenticated = (
            f"Credential={access}/" in request.headers.get("authorization", "")
            and "/eu-west-1/ses/aws4_request"
            in request.headers.get("authorization", "")
            and request.headers.get("x-amz-security-token") == session
        )
        assert authenticated

    def wire(request):
        payload = json.loads(request.payload)
        raw = BytesParser(policy=policy.default).parsebytes(
            b64decode(payload["Content"]["Raw"]["Data"])
        )
        assert raw["Bcc"] is None
        return {
            "from": payload["FromEmailAddress"],
            "destination": payload["Destination"],
            "headers": {
                name: str(raw[name])
                for name in ("From", "To", "Cc", "Reply-To", "Subject")
            },
            "text": raw.get_body(preferencelist=("plain",)).get_content().strip(),
            "html": raw.get_body(preferencelist=("html",)).get_content().strip(),
            "attachments": sorted(
                (
                    part.get_filename(),
                    part.get_content_type(),
                    part.get_payload(decode=True),
                )
                for part in raw.walk()
                if part.get_filename()
            ),
        }

    assert wire(records[0]) == wire(records[2])


async def test_sendmail_uses_argument_vector_and_omits_bcc_from_mime(tmp_path):
    executable = tmp_path / "sendmail"
    executable.write_text(
        f"#!{sys.executable}\n"
        "import json, sys\nfrom pathlib import Path\n"
        "root = Path(__file__).parent\n"
        "(root / 'envelope.json').write_text(json.dumps(sys.argv[1:]))\n"
        "(root / 'message.eml').write_bytes(sys.stdin.buffer.read())\n",
        encoding="utf-8",
    )
    executable.chmod(0o700)
    result = await SendmailEmail(path=str(executable)).send_mail(_message())
    assert json.loads((tmp_path / "envelope.json").read_text()) == [
        "-i",
        "-f",
        "sender@example.test",
        "--",
        *result.accepted,
    ]
    message = BytesParser(policy=policy.default).parsebytes(
        (tmp_path / "message.eml").read_bytes()
    )
    assert message["Message-ID"] == result.message_id
    assert message["Bcc"] is None and result.accepted[-1] == "private@example.test"
    assert (
        message.get_body(preferencelist=("html",))
        .get_content()
        .startswith("<p>Rich text</p>")
    )
    attachments = {
        part.get_filename(): part.get_payload(decode=True)
        for part in message.walk()
        if part.get_filename() is not None
    }
    assert attachments == {"notes.txt": b"Hello", "image.png": b"sample image"}
    node = shutil.which("node")
    node_packages = os.getenv("MOLECULE_TEST_JSONWEBTOKEN_DIR")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/emails/sendmail/src/sendMail.ts"
    )
    if node is not None and node_packages and source.is_file():
        reference = await asyncio.to_thread(
            subprocess.run,
            [
                node,
                "--input-type=module",
                "-e",
                """
            import { readFileSync } from 'node:fs';
            import { createRequire, registerHooks } from 'node:module';
            import { pathToFileURL } from 'node:url';
            const { source, nodeRoot } = JSON.parse(readFileSync(0, 'utf8'));
            const require = createRequire(pathToFileURL(`${nodeRoot}/package.json`));
            const mailer = pathToFileURL(require.resolve('nodemailer')).href;
            registerHooks({ resolve(name, context, next) {
              if (name === 'nodemailer') return next(mailer, context);
              if (name === './transport.js') return next(new URL('./transport.ts', source).href, context);
              if (name === '@molecule/api-analytics') {
                return next('data:text/javascript,export const trackBondFailure = () => {}', context);
              }
              return next(name, context);
            }});
            const { sendMail } = await import(source);
            const result = await sendMail({
              from: {address:'sender@example.test', name:'Project, Inc.'},
              to: [{address:'recipient@example.test', name:'Recipient'}, 'another@example.test'],
              subject: 'Project notice', text: 'Plain text', html: "<p>Rich text</p><img src='cid:cover'>",
              cc: 'copy@example.test', bcc: 'private@example.test', replyTo: 'reply@example.test',
              attachments: [
                {filename:'image.png', content:Buffer.from('sample image'), contentType:'image/png', cid:'cover'},
                {filename:'notes.txt', content:'SGVsbG8=', contentType:'text/plain', encoding:'base64'},
              ],
            });
            console.log(JSON.stringify(result));
            """,
            ],
            input=json.dumps({"source": source.as_uri(), "nodeRoot": node_packages}),
            env={"SENDMAIL_PATH": str(executable)},
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
        assert reference.returncode == 0, reference.stderr
        expected = json.loads(reference.stdout)
        received = BytesParser(policy=policy.default).parsebytes(
            (tmp_path / "message.eml").read_bytes()
        )
        assert (list(result.accepted), list(result.rejected), result.response) == (
            expected["accepted"],
            expected["rejected"],
            expected["response"],
        )
        assert received["Message-ID"] == expected["messageId"]
        for field in ("From", "To", "Cc", "Reply-To", "Subject"):
            assert received[field] == message[field]
        for media_type in ("plain", "html"):
            assert (
                received.get_body(preferencelist=(media_type,)).get_content().strip()
                == message.get_body(preferencelist=(media_type,)).get_content().strip()
            )
        assert {
            part.get_filename(): part.get_payload(decode=True)
            for part in received.walk()
            if part.get_filename() is not None
        } == attachments
    executable.write_text(
        f"#!{sys.executable}\nraise SystemExit(7)\n", encoding="utf-8"
    )
    failure_reported = asyncio.Event()
    reports = []

    class CaptureAnalytics(NoopAnalytics):
        async def track(self, event):
            reports.append(event)
            failure_reported.set()

    analytics = Analytics(BondRegistry())
    analytics.set_provider(CaptureAnalytics())
    with pytest.raises(RuntimeError, match="exited with status 7"):
        await SendmailEmail(path=str(executable), analytics=analytics).send_mail(
            _message()
        )
    await asyncio.wait_for(failure_reported.wait(), 2)
    assert reports == [
        {
            "name": "bond.failure",
            "properties": {
                "bond": "emails-sendmail",
                "operation": "send",
                "errorName": "SendmailError",
            },
        }
    ]


async def test_sendmail_rejects_invalid_envelopes_and_incomplete_delivery(tmp_path):
    private_path = tmp_path / uuid4().hex / "sendmail"
    provider = SendmailEmail(path=str(private_path))
    with pytest.raises(ValueError, match="requires valid envelope addresses"):
        await provider.send_mail(replace(_message(), to="-option@example.test"))
    with pytest.raises(
        RuntimeError, match="could not be started \\(ENOENT\\)"
    ) as missing:
        await provider.send_mail(_message())
    assert str(private_path) not in str(missing.value)

    private_path.parent.mkdir()
    private_path.write_text(
        f"#!{sys.executable}\nraise SystemExit(0)\n", encoding="utf-8"
    )
    private_path.chmod(0o700)
    message = replace(_message(), attachments=(Attachment("bulk.txt", b"x" * (2**20)),))
    with pytest.raises(RuntimeError, match="exited before the message was written"):
        await provider.send_mail(message)
