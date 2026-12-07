"""Asynchronous IMAP folders, messages, flags, moves, and deletion."""

from __future__ import annotations

import asyncio
import ssl
from collections.abc import Callable, Sequence
from datetime import UTC, date, datetime
from email import policy
from email.header import decode_header, make_header
from email.parser import BytesParser
from email.utils import getaddresses
from typing import TYPE_CHECKING, Literal, NotRequired, TypedDict, cast

from molecule_api.bonds.emails_inbound_wire import combine_headers, unwrap_message_id

if TYPE_CHECKING:
    from imapclient import IMAPClient
    from imapclient.response_types import Address, Envelope


PasswordAuth = TypedDict("PasswordAuth", {"user": str, "pass": str})


class OAuthAuth(TypedDict):
    user: str
    accessToken: str


class ImapTLS(TypedDict, total=False):
    rejectUnauthorized: bool


class ImapConfig(TypedDict):
    host: str
    port: int
    secure: NotRequired[bool]
    auth: PasswordAuth | OAuthAuth
    tls: NotRequired[ImapTLS]
    timeout: NotRequired[float]


class ImapFolder(TypedDict):
    path: str
    name: str
    delimiter: str
    specialUse: NotRequired[str]
    subscribed: bool


class ImapAddress(TypedDict):
    address: str
    name: NotRequired[str]


MessageSummary = TypedDict(
    "MessageSummary",
    {
        "uid": int,
        "from": list[ImapAddress],
        "to": list[ImapAddress],
        "subject": str,
        "date": datetime,
        "hasAttachments": bool,
        "flags": list[str],
    },
)


class Attachment(TypedDict):
    filename: NotRequired[str]
    contentId: NotRequired[str]
    contentType: str
    content: bytes
    size: int
    inline: bool


FullMessage = TypedDict(
    "FullMessage",
    {
        "uid": int,
        "from": list[ImapAddress],
        "to": list[ImapAddress],
        "cc": NotRequired[list[ImapAddress]],
        "subject": str,
        "date": datetime,
        "text": NotRequired[str],
        "html": NotRequired[str],
        "attachments": list[Attachment],
        "headers": dict[str, str | list[str]],
    },
)


class ListMessagesOptions(TypedDict):
    folder: str
    limit: NotRequired[int]
    offset: NotRequired[int]
    since: NotRequired[datetime | date]
    search: NotRequired[str]


type ImapErrorCode = Literal[
    "auth-failed",
    "connection-failed",
    "folder-not-found",
    "message-not-found",
    "not-connected",
    "no-folder-selected",
    "protocol-error",
]
_EPOCH = datetime.fromtimestamp(0, UTC)
_SPECIAL = {
    "\\All",
    "\\Archive",
    "\\Drafts",
    "\\Flagged",
    "\\Important",
    "\\Junk",
    "\\Sent",
    "\\Trash",
    "\\Inbox",
}


class ImapError(Exception):
    def __init__(self, code: ImapErrorCode, message: str) -> None:
        super().__init__(message)
        self.code = code


def _text(value: object) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value if isinstance(value, str) else ""


def _decode_header(value: object) -> str:
    text = _text(value)
    try:
        return str(make_header(decode_header(text))).strip()
    except (UnicodeError, LookupError, ValueError):
        return text.strip()


def _date(value: datetime | None) -> datetime:
    return (
        value.replace(tzinfo=value.tzinfo or UTC).astimezone(UTC)
        if isinstance(value, datetime)
        else _EPOCH
    )


def _addresses(values: Sequence[Address] | None) -> list[ImapAddress]:
    result: list[ImapAddress] = []
    for address in values or ():
        mailbox, host = _text(address.mailbox), _text(address.host)
        if not mailbox or not host:
            continue
        mapped: ImapAddress = {"address": f"{mailbox}@{host}"}
        if name := _decode_header(address.name):
            mapped["name"] = name
        result.append(mapped)
    return result


def _fields(node: object) -> dict[str, str]:
    if not isinstance(node, (tuple, list)):
        return {}
    return {
        _text(key).lower(): _text(value)
        for key, value in zip(node[::2], node[1::2], strict=False)
    }


def _has_attachment(node: object) -> bool:
    if not isinstance(node, (tuple, list)) or not node:
        return False
    if isinstance(node[0], list):
        return any(_has_attachment(part) for part in node[0])
    if isinstance(node[0], tuple):
        return any(_has_attachment(part) for part in node if isinstance(part, tuple))
    kind, subtype = (
        _text(node[0]).lower(),
        _text(node[1]).lower() if len(node) > 1 else "",
    )
    disposition_index = 8 + (
        1 if kind == "text" else 3 if (kind, subtype) == ("message", "rfc822") else 0
    )
    disposition = node[disposition_index] if len(node) > disposition_index else None
    category = (
        _text(disposition[0]).lower()
        if isinstance(disposition, (tuple, list)) and disposition
        else ""
    )
    filename = (
        _fields(disposition[1]).get("filename")
        if isinstance(disposition, (tuple, list)) and len(disposition) > 1
        else None
    )
    if not filename and len(node) > 2:
        filename = _fields(node[2]).get("name")
    if category == "attachment" or (filename and category != "inline"):
        return True
    return bool(
        (kind, subtype) == ("message", "rfc822")
        and len(node) > 8
        and _has_attachment(node[8])
    )


def _folder(
    raw: tuple[tuple[bytes, ...], bytes | None, str], subscribed: set[str]
) -> ImapFolder:
    flags, raw_delimiter, path = raw
    delimiter = _text(raw_delimiter) or "/"
    result: ImapFolder = {
        "path": path,
        "name": path.rsplit(delimiter, 1)[-1],
        "delimiter": delimiter,
        "subscribed": path in subscribed or b"\\Subscribed" in flags,
    }
    special = next((flag for value in flags if (flag := _text(value)) in _SPECIAL), "")
    if special:
        result["specialUse"] = special
    elif path.upper() == "INBOX":
        result["specialUse"] = "\\Inbox"
    return result


def _wire_string(value: str) -> str:
    if any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise ImapError(
            "protocol-error", "IMAP command values cannot contain control characters."
        )
    return value


def _uid(value: int) -> int:
    if (
        not isinstance(value, int)
        or isinstance(value, bool)
        or not 1 <= value <= 2**32 - 1
    ):
        raise ImapError("message-not-found", "Invalid message UID.")
    return value


def _full_message(uid: int, envelope: Envelope | None, raw: bytes) -> FullMessage:
    parsed = BytesParser(policy=policy.default).parsebytes(raw)
    result: FullMessage = {
        "uid": uid,
        "from": _addresses(envelope.from_) if envelope else [],
        "to": _addresses(envelope.to) if envelope else [],
        "subject": _decode_header(envelope.subject)
        if envelope
        else _text(parsed.get("Subject")).strip(),
        "date": _date(envelope.date) if envelope else _EPOCH,
        "attachments": [],
        "headers": combine_headers(
            (name, str(value)) for name, value in parsed.items()
        ),
    }
    if not envelope:
        for header, key in (("From", "from"), ("To", "to")):
            addresses: list[ImapAddress] = []
            for name, address in getaddresses(parsed.get_all(header, [])):
                if address:
                    entry: ImapAddress = {"address": address}
                    if name:
                        entry["name"] = name
                    addresses.append(entry)
            if key == "from":
                result["from"] = addresses
            else:
                result["to"] = addresses
    if envelope and (cc := _addresses(envelope.cc)):
        result["cc"] = cc
    for part in parsed.walk():
        if part.is_multipart():
            continue
        disposition = part.get_content_disposition()
        kind = part.get_content_type()
        filename = part.get_filename()
        content_id = unwrap_message_id(part.get("Content-ID"))
        if (
            not filename
            and disposition != "attachment"
            and not content_id
            and kind in {"text/plain", "text/html"}
        ):
            try:
                original = part.get_content()
            except (LookupError, UnicodeError):
                data = part.get_payload(decode=True)
                original = (
                    data.decode("utf-8", errors="replace")
                    if isinstance(data, bytes)
                    else ""
                )
            if isinstance(original, str):
                if kind == "text/plain":
                    result.setdefault("text", original)
                else:
                    result.setdefault("html", original)
        elif filename or content_id or disposition in {"attachment", "inline"}:
            original_bytes = part.get_payload(decode=True)
            content = original_bytes if isinstance(original_bytes, bytes) else b""
            attachment: Attachment = {
                "contentType": kind,
                "content": content,
                "size": len(content),
                "inline": disposition == "inline"
                or (content_id is not None and disposition != "attachment"),
            }
            if filename:
                attachment["filename"] = filename
            if content_id:
                attachment["contentId"] = content_id
            result["attachments"].append(attachment)
    return result


class ImapClient:
    def __init__(self, driver: IMAPClient) -> None:
        self._driver = driver
        self._folder: str | None = None
        self._open = True
        self._lock = asyncio.Lock()

    async def _call[T](self, action: Callable[[], T], *, folder: bool = False) -> T:
        from imapclient.exceptions import IMAPClientError

        async with self._lock:
            if not self._open:
                raise ImapError("not-connected", "IMAP client has been disconnected.")
            if folder and self._folder is None:
                raise ImapError("no-folder-selected", "Select an IMAP folder first.")
            operation = asyncio.create_task(asyncio.to_thread(action))
            try:
                return await asyncio.shield(operation)
            except asyncio.CancelledError:
                # The thread owns the connection until the current command completes.
                await asyncio.gather(operation, return_exceptions=True)
                raise
            except (IMAPClientError, OSError) as error:
                if (
                    "NONEXISTENT" in str(error).upper()
                    or "NO SUCH MAILBOX" in str(error).upper()
                ):
                    raise ImapError(
                        "folder-not-found", "IMAP folder was not found."
                    ) from None
                raise ImapError(
                    "protocol-error", "The IMAP command could not complete."
                ) from None

    async def list_folders(self) -> list[ImapFolder]:
        def operation() -> list[ImapFolder]:
            subscribed = {path for _, _, path in self._driver.list_sub_folders()}
            return [_folder(item, subscribed) for item in self._driver.list_folders()]

        return await self._call(operation)

    def _select(self, name: str) -> None:
        self._driver.select_folder(_wire_string(name))
        self._folder = name

    async def select_folder(self, name: str) -> None:
        await self._call(lambda: self._select(name))

    async def list_messages(self, options: ListMessagesOptions) -> list[MessageSummary]:
        def operation() -> list[MessageSummary]:
            folder = options["folder"]
            if self._folder != folder:
                self._select(folder)
            criteria: list[str | date] = []
            if since := options.get("since"):
                criteria.extend(("SINCE", since))
            if term := options.get("search"):
                criteria.extend(("TEXT", _wire_string(term)))
            identifiers = sorted(
                self._driver.search(
                    criteria or ["ALL"],
                    charset="UTF-8" if term and not term.isascii() else None,
                ),
                reverse=True,
            )
            offset = max(0, options.get("offset", 0))
            page = identifiers[offset : offset + max(0, options.get("limit", 50))]
            if not page:
                return []
            data = self._driver.fetch(page, ["ENVELOPE", "FLAGS", "BODYSTRUCTURE"])
            result: list[MessageSummary] = []
            for uid, row in sorted(data.items(), reverse=True):
                envelope: Envelope | None = row.get(b"ENVELOPE")
                result.append(
                    {
                        "uid": uid,
                        "from": _addresses(envelope.from_) if envelope else [],
                        "to": _addresses(envelope.to) if envelope else [],
                        "subject": _decode_header(envelope.subject) if envelope else "",
                        "date": _date(envelope.date) if envelope else _EPOCH,
                        "hasAttachments": _has_attachment(row.get(b"BODYSTRUCTURE")),
                        "flags": [_text(flag) for flag in row.get(b"FLAGS", ())],
                    }
                )
            return result

        return await self._call(operation)

    async def fetch_message(self, uid: int) -> FullMessage:
        def operation() -> FullMessage:
            item = _uid(uid)
            row = self._driver.fetch([item], ["ENVELOPE", "BODY.PEEK[]"]).get(item)
            if row is None:
                raise ImapError("message-not-found", "IMAP message was not found.")
            raw = row.get(b"BODY[]") or b""
            return _full_message(item, row.get(b"ENVELOPE"), raw)

        return await self._call(operation, folder=True)

    async def mark_read(self, uid: int) -> None:
        await self._call(
            lambda: self._driver.add_flags([_uid(uid)], [b"\\Seen"], silent=True),
            folder=True,
        )

    async def mark_unread(self, uid: int) -> None:
        await self._call(
            lambda: self._driver.remove_flags([_uid(uid)], [b"\\Seen"], silent=True),
            folder=True,
        )

    def _delete(self, uid: int) -> None:
        if not self._driver.has_capability("UIDPLUS"):
            raise ImapError(
                "protocol-error", "The IMAP server cannot expunge one message by UID."
            )
        self._driver.delete_messages([uid], silent=True)
        self._driver.uid_expunge([uid])

    async def move_message(self, uid: int, to_folder: str) -> None:
        def operation() -> None:
            item, folder = _uid(uid), _wire_string(to_folder)
            if self._driver.has_capability("MOVE"):
                self._driver.move([item], folder)
            elif self._driver.has_capability("UIDPLUS"):
                self._driver.copy([item], folder)
                self._delete(item)
            else:
                raise ImapError(
                    "protocol-error", "The IMAP server has neither MOVE nor UIDPLUS."
                )

        await self._call(operation, folder=True)

    async def delete_message(self, uid: int) -> None:
        await self._call(lambda: self._delete(_uid(uid)), folder=True)

    async def disconnect(self) -> None:
        from imapclient.exceptions import IMAPClientError

        def close() -> None:
            try:
                self._driver.logout()
            except (IMAPClientError, OSError):
                try:
                    self._driver.shutdown()
                except OSError:
                    pass

        async with self._lock:
            if self._open:
                self._open, self._folder = False, None
                await asyncio.to_thread(close)


async def connect_imap(config: ImapConfig) -> ImapClient:
    """Authenticate a TLS-capable IMAP session using a password or OAuth token."""
    from imapclient import IMAPClient
    from imapclient.exceptions import IMAPClientError, LoginError

    def connect() -> ImapClient:
        enabled = config.get("secure", config["port"] == 993)
        context = ssl.create_default_context()
        if config.get("tls", {}).get("rejectUnauthorized") is False:
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
        try:
            driver = IMAPClient(
                _wire_string(config["host"]),
                port=config["port"],
                use_uid=True,
                ssl=enabled,
                ssl_context=context if enabled else None,
                timeout=config.get("timeout", 15),
            )
        except (IMAPClientError, OSError, ValueError):
            raise ImapError(
                "connection-failed", "Could not connect to the IMAP server."
            ) from None
        try:
            if not enabled and driver.has_capability("STARTTLS"):
                driver.starttls(context)
            auth = config["auth"]
            user = _wire_string(auth["user"])
            if "accessToken" in auth:
                driver.oauth2_login(
                    user, _wire_string(cast(OAuthAuth, auth)["accessToken"])
                )
            else:
                driver.login(user, _wire_string(auth["pass"]))
        except (LoginError, IMAPClientError, OSError, ImapError) as error:
            try:
                driver.shutdown()
            except OSError:
                pass
            if isinstance(error, LoginError):
                raise ImapError("auth-failed", "IMAP authentication failed.") from None
            raise ImapError(
                "connection-failed", "Could not initialize the IMAP session."
            ) from None
        return ImapClient(driver)

    operation = asyncio.create_task(asyncio.to_thread(connect))
    try:
        return await asyncio.shield(operation)
    except asyncio.CancelledError:
        [result] = await asyncio.gather(operation, return_exceptions=True)
        if isinstance(result, ImapClient):
            await result.disconnect()
        raise
