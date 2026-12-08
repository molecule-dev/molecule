"""IMAP client behavior against a local wire fixture and optional local mail service."""

import asyncio
import json
import os
import smtplib
import socketserver
import subprocess
from datetime import UTC, datetime
from email.message import EmailMessage
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.imap import (
    ImapError,
    classify_text_part,
    connect_imap,
    detect_has_attachments,
    flatten_body_structure,
    is_attachment_part,
    normalize_envelope,
    normalize_flags,
    normalize_folder,
    parse_headers,
)

pytest.importorskip("imapclient")


def test_imap_metadata_matches_the_typescript_utilities():
    root = Path(__file__).resolve().parents[2]
    cases = [
        {},
        {
            "headers": "Subject: =?UTF-8?Q?Caf=C3=A9?=\r\nX-Trace: first\r\n\tcontinued\r\nX-Trace: second\r\nignored line",
            "root": {
                "type": "multipart/mixed",
                "childNodes": [
                    {"part": "1", "type": "TEXT/PLAIN", "encoding": "7bit"},
                    {
                        "type": "multipart/related",
                        "childNodes": [
                            {"type": "text/html", "id": "<body@example.test>"},
                            {
                                "part": "2.2",
                                "type": "image/png",
                                "disposition": "INLINE",
                                "id": "<logo@example.test>",
                                "size": 42,
                            },
                        ],
                    },
                    {"parameters": {"name": "data.bin"}, "encoding": "BASE64"},
                    {
                        "type": "text/plain",
                        "disposition": "attachment",
                        "dispositionParameters": {"filename": "note.txt"},
                    },
                ],
            },
            "envelope": {
                "from": [
                    {"address": "creator@example.test", "name": "Creator"},
                    {"name": "Malformed"},
                ],
                "to": [{"address": "reader@example.test", "name": ""}],
                "subject": "  A subject  ",
                "date": "2026-12-08T04:00:00+02:00",
            },
            "flags": ["\\Seen", "$Custom", "\\Flagged"],
            "folder": {
                "path": "Root.Archive",
                "delimiter": ".",
                "specialUse": "\\Archive",
            },
        },
        {
            "headers": "from: sender@example.test\nBad Header: skipped\nx-test:  two spaces\nX-A: leading",
            "root": {
                "type": "image/png",
                "disposition": "inline",
                "parameters": {"name": "inline.png"},
            },
            "envelope": {
                "date": "not a date",
                "cc": [{"address": "copy@example.test"}],
            },
            "folder": {"path": "primary", "name": "", "subscribed": True},
        },
    ]
    run = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            import { parseHeaders } from './packages/api/utilities/imap/src/headers.ts';
            import { flattenBodyStructure, classifyTextPart, isAttachmentPart } from './packages/api/utilities/imap/src/bodyStructure.ts';
            import { detectHasAttachments, normalizeEnvelope, normalizeFlags, normalizeFolder } from './packages/api/utilities/imap/src/normalize.ts';
            const cases = JSON.parse(readFileSync(0, 'utf8'));
            console.log(JSON.stringify(cases.map((entry) => {
              const parts = flattenBodyStructure(entry.root);
              return {
                headers: parseHeaders(entry.headers), parts,
                types: parts.map(classifyTextPart), attach: parts.map(isAttachmentPart),
                hasAttachments: detectHasAttachments(entry.root),
                envelope: normalizeEnvelope(entry.envelope), flags: normalizeFlags(entry.flags),
                folder: entry.folder ? normalizeFolder(entry.folder) : null,
              };
            })));
            """,
        ],
        cwd=root,
        input=json.dumps(cases),
        capture_output=True,
        text=True,
        check=True,
    )
    for entry, expected in zip(cases, json.loads(run.stdout), strict=True):
        parts = flatten_body_structure(entry.get("root"))
        envelope = normalize_envelope(entry.get("envelope"))
        assert {
            "headers": parse_headers(entry.get("headers")),
            "parts": parts,
            "types": [classify_text_part(part) for part in parts],
            "attach": [is_attachment_part(part) for part in parts],
            "hasAttachments": detect_has_attachments(entry.get("root")),
            "envelope": {
                **envelope,
                "date": envelope["date"]
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z"),
            },
            "flags": normalize_flags(entry.get("flags")),
            "folder": normalize_folder(entry["folder"]) if "folder" in entry else None,
        } == expected


@pytest.fixture
def imap_fixture():
    calls = []
    raw = EmailMessage()
    raw["Subject"] = "Local fixture"
    raw["Date"] = "Wed, 03 Feb 2027 09:00:00 +0000"
    raw["From"] = "Example <from@example.org>"
    raw["To"] = "Recipient <to@example.org>"
    raw["Cc"] = "copied@example.org"
    raw["X-Trace"] = "first"
    raw["X-Trace"] = "second"
    raw.set_content("Plain fixture")
    raw.add_alternative("<p>HTML fixture</p>", subtype="html")
    raw.add_attachment(
        b"\x00proof",
        maintype="application",
        subtype="octet-stream",
        filename="sample.dat",
    )
    full = raw.as_bytes()
    envelope = b'("Wed, 03 Feb 2027 09:00:00 +0000" "Local fixture" (("Example" NIL "from" "example.org")) NIL NIL (("Recipient" NIL "to" "example.org")) ((NIL NIL "copied" "example.org")) NIL NIL NIL)'
    body = b'(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 14 1 NIL NIL)("APPLICATION" "OCTET-STREAM" ("NAME" "sample.dat") NIL NIL "BASE64" 8 NIL ("ATTACHMENT" ("FILENAME" "sample.dat"))) "MIXED" NIL NIL NIL)'

    class Handler(socketserver.StreamRequestHandler):
        def write(self, data):
            self.wfile.write(data + b"\r\n")

        def handle(self):
            self.write(b"* OK IMAP fixture ready")
            folders = {b"INBOX": {1: False, 3: False, 7: False}, b"Archive": {}}
            selected = b"INBOX"
            while line := self.rfile.readline().strip():
                tag, command, *tail = line.split(maxsplit=2)
                args = tail[0] if tail else b""
                command = command.upper()
                calls.append(command.decode())
                if command == b"CAPABILITY":
                    self.write(b"* CAPABILITY IMAP4rev1 UIDPLUS MOVE AUTH=XOAUTH2")
                elif command == b"LOGIN":
                    if not args.startswith(b"fixture-user "):
                        self.write(tag + b" NO [AUTHENTICATIONFAILED] Invalid login")
                        continue
                elif command == b"AUTHENTICATE":
                    self.write(b"+")
                    self.rfile.readline()
                elif command in (b"LIST", b"LSUB"):
                    self.write(b"* " + command + b' (\\HasNoChildren) "/" "INBOX"')
                    if command == b"LIST":
                        self.write(b'* LIST (\\HasNoChildren \\Archive) "/" "Archive"')
                elif command == b"SELECT":
                    selected = args.strip(b'"')
                    if selected not in folders:
                        self.write(tag + b" NO [NONEXISTENT] No such mailbox")
                        continue
                    self.write(b"* FLAGS (\\Seen \\Deleted)")
                    self.write(f"* {len(folders[selected])} EXISTS".encode())
                    self.write(b"* OK [UIDVALIDITY 1] Fixture validity")
                elif command == b"UID":
                    sub, *arguments = args.split(maxsplit=1)
                    sub = sub.upper()
                    value = arguments[0] if arguments else b""
                    calls.append(sub.decode())
                    if sub == b"SEARCH":
                        ids = b" ".join(
                            str(uid).encode() for uid in sorted(folders[selected])
                        )
                        self.write(b"* SEARCH " + ids)
                    elif sub == b"FETCH":
                        which, query = value.split(maxsplit=1)
                        for uid in map(int, which.split(b",")):
                            if uid not in folders[selected]:
                                continue
                            start = (
                                f"* 1 FETCH (UID {uid} ENVELOPE ".encode() + envelope
                            )
                            seen = b"(\\Seen)" if folders[selected][uid] else b"()"
                            if b"BODY.PEEK[]" in query:
                                self.write(
                                    start
                                    + b" BODY[] {"
                                    + str(len(full)).encode()
                                    + b"}"
                                )
                                self.wfile.write(full)
                                self.write(b")")
                            else:
                                self.write(
                                    start
                                    + b" FLAGS "
                                    + seen
                                    + b" BODYSTRUCTURE "
                                    + body
                                    + b")"
                                )
                    elif sub == b"STORE":
                        uid, flag, *modifiers = value.split(maxsplit=2)
                        if b"\\Seen" in modifiers[0]:
                            folders[selected][int(uid)] = flag.startswith(b"+")
                    elif sub == b"MOVE":
                        uid, folder = value.split(maxsplit=1)
                        target = folder.strip(b'"')
                        if target not in folders:
                            self.write(tag + b" NO [NONEXISTENT] No such mailbox")
                            continue
                        folders[target][int(uid)] = folders[selected].pop(int(uid))
                    elif sub == b"EXPUNGE":
                        folders[selected].pop(int(value), None)
                elif command == b"LOGOUT":
                    self.write(b"* BYE Logging out")
                    self.write(tag + b" OK Logout complete")
                    return
                self.write(tag + b" OK " + command + b" complete")

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield (
                {
                    "host": "127.0.0.1",
                    "port": server.server_address[1],
                    "secure": False,
                    "auth": {"user": "fixture-user", "pass": "fixture-password"},
                },
                calls,
            )
        finally:
            server.shutdown()
            thread.join()


async def test_imap_uid_order_mailboxes_mime_and_mutations(imap_fixture):
    config, calls = imap_fixture
    client = await connect_imap(config)
    try:
        assert await client.list_folders() == [
            {
                "path": "INBOX",
                "name": "INBOX",
                "delimiter": "/",
                "specialUse": "\\Inbox",
                "subscribed": True,
            },
            {
                "path": "Archive",
                "name": "Archive",
                "delimiter": "/",
                "specialUse": "\\Archive",
                "subscribed": False,
            },
        ]
        with pytest.raises(ImapError) as unselected:
            await client.fetch_message(7)
        assert unselected.value.code == "no-folder-selected"
        messages = await client.list_messages(
            {
                "folder": "INBOX",
                "limit": 2,
                "offset": 1,
                "search": "fixture",
                "since": datetime(2027, 1, 1, tzinfo=UTC),
            }
        )
        assert [message["uid"] for message in messages] == [3, 1]
        assert messages[0]["hasAttachments"] is True and messages[0]["date"].hour == 9
        assert messages[0]["from"] == [
            {"name": "Example", "address": "from@example.org"}
        ]
        full = await client.fetch_message(7)
        assert (
            full["subject"] == "Local fixture"
            and full["text"].strip() == "Plain fixture"
            and full["html"].strip() == "<p>HTML fixture</p>"
        )
        assert full["headers"]["x-trace"] == ["first", "second"]
        assert full["cc"] == [{"address": "copied@example.org"}]
        assert full["attachments"] == [
            {
                "filename": "sample.dat",
                "contentType": "application/octet-stream",
                "content": b"\x00proof",
                "size": 6,
                "inline": False,
            }
        ]
        await client.mark_read(7)
        assert (await client.list_messages({"folder": "INBOX", "limit": 1}))[0][
            "flags"
        ] == ["\\Seen"]
        await client.mark_unread(7)
        await client.move_message(7, "Archive")
        with pytest.raises(ImapError) as missing:
            await client.fetch_message(7)
        assert missing.value.code == "message-not-found"
        assert (await client.list_messages({"folder": "Archive"}))[0]["uid"] == 7
        await client.delete_message(7)
        assert await client.list_messages({"folder": "Archive"}) == []
        with pytest.raises(ImapError) as folder:
            await client.select_folder("Unknown")
        assert folder.value.code == "folder-not-found"
        assert "MOVE" in calls and "EXPUNGE" in calls
    finally:
        await client.disconnect()
    with pytest.raises(ImapError) as closed:
        await client.list_folders()
    assert closed.value.code == "not-connected"


async def test_imap_authentication_mapping_and_oauth(imap_fixture):
    config, calls = imap_fixture
    with pytest.raises(ImapError) as denied:
        await connect_imap(
            {**config, "auth": {"user": "incorrect", "pass": "synthetic"}}
        )
    assert denied.value.code == "auth-failed"
    client = await connect_imap(
        {**config, "auth": {"user": "fixture-user", "accessToken": "fixture-token"}}
    )
    assert "AUTHENTICATE" in calls
    await client.disconnect()


@pytest.mark.skipif(
    not os.getenv("MOLECULE_TEST_IMAP_PORT"), reason="Local IMAP and SMTP are opt-in"
)
async def test_local_imap_and_smtp_service():
    token = uuid4().hex
    message = EmailMessage()
    message["From"] = "sender@example.org"
    message["To"] = "fixture@example.org"
    message["Subject"] = "Local IMAP " + token
    message.set_content("Delivered through local SMTP")

    def send():
        with smtplib.SMTP(
            "127.0.0.1", int(os.environ["MOLECULE_TEST_IMAP_SMTP_PORT"]), timeout=5
        ) as smtp:
            smtp.send_message(message)

    await asyncio.to_thread(send)
    client = await connect_imap(
        {
            "host": "127.0.0.1",
            "port": int(os.environ["MOLECULE_TEST_IMAP_PORT"]),
            "secure": False,
            "auth": {"user": "fixture", "pass": "fixture-password"},
        }
    )
    try:
        messages = await client.list_messages({"folder": "INBOX", "search": token})
        assert messages and messages[0]["subject"] == message["Subject"]
        uid = messages[0]["uid"]
        assert (await client.fetch_message(uid))[
            "text"
        ].strip() == "Delivered through local SMTP"
        await client.mark_read(uid)
        assert (
            "\\Seen"
            in (await client.list_messages({"folder": "INBOX", "search": token}))[0][
                "flags"
            ]
        )
    finally:
        await client.disconnect()
