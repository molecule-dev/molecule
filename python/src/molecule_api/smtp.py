"""Connect to a caller-configured SMTP relay and send MIME messages."""

import asyncio
import smtplib
import ssl
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from math import isfinite
from mimetypes import guess_type
from pathlib import Path
from typing import Literal

from molecule_api.bonds.email_wire import MimeEnvelope, header_text, mime_envelope
from molecule_api.emails import (
    Attachment,
    EmailMessage,
    EmailSendResult,
    materialize_attachments,
)

type SmtpErrorCode = Literal[
    "invalid-config",
    "connection-failed",
    "auth-failed",
    "tls-required",
    "send-failed",
    "timeout",
    "disconnected",
]


class SmtpError(Exception):
    def __init__(
        self, code: SmtpErrorCode, message: str, response_code: int | None = None
    ) -> None:
        super().__init__(message)
        self.code = code
        self.response_code = response_code


@dataclass(frozen=True)
class SmtpPasswordAuth:
    user: str
    password: str = field(repr=False)


@dataclass(frozen=True)
class SmtpOAuth2Auth:
    user: str
    access_token: str = field(repr=False)


@dataclass(frozen=True)
class SmtpConfig:
    host: str
    port: int
    auth: SmtpPasswordAuth | SmtpOAuth2Auth | None = None
    secure: bool = False
    require_tls: bool = False
    connection_timeout_ms: float = 30_000
    socket_timeout_ms: float = 30_000
    greeting_timeout_ms: float = 30_000


@dataclass(frozen=True)
class SmtpAttachment:
    filename: str
    content: str | bytes | None = field(default=None, repr=False)
    path: Path | str | None = None
    content_type: str | None = None

    def email_attachment(self) -> Attachment:
        if (self.content is None) == (self.path is None):
            raise ValueError(
                "Email attachments require exactly one of content and path"
            )
        raw = Path(self.path).read_bytes() if self.path is not None else self.content
        assert raw is not None
        return Attachment(
            self.filename, raw, self.content_type or guess_type(self.filename)[0]
        )


@dataclass(frozen=True, repr=False)
class SmtpMessage:
    sender: str
    to: str | Sequence[str]
    subject: str
    text: str | None = None
    html: str | None = None
    cc: str | Sequence[str] = ()
    bcc: str | Sequence[str] = ()
    reply_to: str | None = None
    attachments: Sequence[SmtpAttachment] = ()
    headers: Mapping[str, str | Sequence[str]] = field(default_factory=dict)

    def envelope(self) -> MimeEnvelope:
        message = EmailMessage(
            self.sender,
            self.to,
            self.subject,
            self.text,
            self.html,
            self.cc,
            self.bcc,
            self.reply_to,
            tuple(attachment.email_attachment() for attachment in self.attachments),
        )
        return mime_envelope(
            message, use_crlf=True, headers=self.headers, allow_smtputf8=True
        )


class _GreetingTimeout:
    def __init__(self, *args, greeting_timeout: float, **kwargs):
        self.greeting_timeout = greeting_timeout
        super().__init__(*args, **kwargs)

    def _get_socket(self, host, port, timeout):
        socket = super()._get_socket(host, port, timeout)
        if socket is not None:
            socket.settimeout(self.greeting_timeout)
        return socket

    def getreply(self):
        try:
            return super().getreply()
        except smtplib.SMTPServerDisconnected as error:
            if isinstance(error.__context__, TimeoutError):
                raise TimeoutError("The SMTP reply timed out.") from None
            raise


class _SmtpConnection(_GreetingTimeout, smtplib.SMTP):
    pass


class _TlsSmtpConnection(_GreetingTimeout, smtplib.SMTP_SSL):
    pass


def _validate(config: SmtpConfig) -> None:
    if not isinstance(config, SmtpConfig):
        raise SmtpError("invalid-config", "SMTP connection configuration is required")
    if (
        not isinstance(config.host, str)
        or not config.host
        or any(character.isspace() for character in config.host)
    ):
        raise SmtpError("invalid-config", "SMTP host must be a hostname or IP address")
    if type(config.port) is not int or not 1 <= config.port <= 65_535:
        raise SmtpError("invalid-config", "SMTP port must be between 1 and 65535")
    for timeout in (
        config.connection_timeout_ms,
        config.socket_timeout_ms,
        config.greeting_timeout_ms,
    ):
        if not isfinite(timeout) or timeout <= 0:
            raise SmtpError(
                "invalid-config", "SMTP timeouts must be positive and finite"
            )
    if config.auth is not None and not isinstance(
        config.auth, (SmtpPasswordAuth, SmtpOAuth2Auth)
    ):
        raise SmtpError(
            "invalid-config", "SMTP authentication requires a password or OAuth token"
        )
    if config.auth is not None:
        try:
            header_text(config.auth.user)
        except ValueError:
            raise SmtpError("invalid-config", "SMTP account name is invalid") from None


class SmtpClient:
    def __init__(
        self, config: SmtpConfig, tls_context: ssl.SSLContext | None = None
    ) -> None:
        _validate(config)
        self._config = config
        self._tls = (
            tls_context if tls_context is not None else ssl.create_default_context()
        )
        self._closed = False

    def _authenticate(self, connection: smtplib.SMTP) -> None:
        auth = self._config.auth
        if isinstance(auth, SmtpPasswordAuth):
            connection.login(auth.user, auth.password)
        elif isinstance(auth, SmtpOAuth2Auth):
            sasl = f"user={auth.user}\x01auth=Bearer {auth.access_token}\x01\x01"
            connection.auth(
                "XOAUTH2", lambda challenge=None: sasl if challenge is None else ""
            )

    @staticmethod
    def _rejected(message: str, code: int) -> SmtpError:
        category = "auth-failed" if code in (530, 535) else "send-failed"
        return SmtpError(category, f"{message} ({code}).", code)

    def _deliver(
        self, connection: smtplib.SMTP, envelope: MimeEnvelope
    ) -> EmailSendResult:
        requires_utf8 = not all(
            address.isascii() for address in (envelope.sender, *envelope.recipients)
        )
        if requires_utf8 and not connection.has_extn("smtputf8"):
            raise SmtpError(
                "send-failed", "SMTP transport does not support UTF-8 addresses."
            )
        code, _ = connection.mail(
            envelope.sender,
            options=("SMTPUTF8", "BODY=8BITMIME") if requires_utf8 else (),
        )
        if code != 250:
            raise self._rejected("SMTP rejected the sender", code)
        accepted: list[str] = []
        rejected: list[str] = []
        for address in envelope.recipients:
            code, _ = connection.rcpt(address)
            (accepted if 200 <= code < 300 else rejected).append(address)
        if not accepted:
            raise self._rejected("SMTP rejected all recipients", code)
        code, reply = connection.data(envelope.content)
        if code != 250:
            raise self._rejected("SMTP did not accept the message", code)
        response = reply.decode("utf-8", errors="replace")
        match self._config.auth:
            case (
                SmtpPasswordAuth(password=secret) | SmtpOAuth2Auth(access_token=secret)
            ) if secret:
                response = response.replace(secret, "[REDACTED]")
        return EmailSendResult(
            tuple(accepted),
            tuple(rejected),
            envelope.message_id,
            f"{code} {response}" if response else str(code),
        )

    def _run(self, envelope: MimeEnvelope | None) -> EmailSendResult | None:
        config = self._config
        timeout = config.connection_timeout_ms / 1000
        failure: SmtpErrorCode = (
            "connection-failed" if envelope is None else "send-failed"
        )
        client: smtplib.SMTP | None = None
        try:
            greeting_timeout = config.greeting_timeout_ms / 1000
            if config.secure:
                client = _TlsSmtpConnection(
                    config.host,
                    config.port,
                    timeout=timeout,
                    greeting_timeout=greeting_timeout,
                    context=self._tls,
                )
            else:
                client = _SmtpConnection(
                    config.host,
                    config.port,
                    timeout=timeout,
                    greeting_timeout=greeting_timeout,
                )
            assert client.sock is not None
            client.sock.settimeout(config.socket_timeout_ms / 1000)
            client.ehlo_or_helo_if_needed()
            if not config.secure:
                if client.has_extn("starttls"):
                    try:
                        client.starttls(context=self._tls)
                    except (smtplib.SMTPException, ssl.SSLError) as error:
                        code = (
                            error.smtp_code
                            if isinstance(error, smtplib.SMTPResponseException)
                            else None
                        )
                        raise SmtpError(
                            "tls-required", "SMTP STARTTLS failed.", code
                        ) from None
                    client.ehlo_or_helo_if_needed()
                elif config.require_tls:
                    raise SmtpError(
                        "tls-required", "The SMTP server does not offer STARTTLS."
                    )
            try:
                self._authenticate(client)
            except (smtplib.SMTPException, UnicodeError) as error:
                code = (
                    error.smtp_code
                    if isinstance(error, smtplib.SMTPResponseException)
                    else None
                )
                raise SmtpError(
                    "auth-failed", "SMTP authentication failed.", code
                ) from None
            return self._deliver(client, envelope) if envelope is not None else None
        except TimeoutError:
            raise SmtpError("timeout", "SMTP connection timed out.") from None
        except ssl.SSLError:
            raise SmtpError("tls-required", "SMTP TLS verification failed.") from None
        except smtplib.SMTPServerDisconnected:
            raise SmtpError("connection-failed", "SMTP connection failed.") from None
        except smtplib.SMTPConnectError as error:
            raise SmtpError(
                "connection-failed",
                f"SMTP opening greeting failed ({error.smtp_code}).",
                error.smtp_code,
            ) from None
        except smtplib.SMTPResponseException as error:
            if error.smtp_code in (530, 535):
                failure = "auth-failed"
            raise SmtpError(
                failure, f"SMTP replied with {error.smtp_code}.", error.smtp_code
            ) from None
        except (smtplib.SMTPException, UnicodeError):
            raise SmtpError(failure, "The SMTP operation failed.") from None
        except OSError:
            raise SmtpError("connection-failed", "SMTP connection failed.") from None
        finally:
            if client is not None:
                client.close()

    def _ensure_open(self) -> None:
        if self._closed:
            raise SmtpError("disconnected", "The SMTP client is disconnected")

    async def verify(self) -> None:
        self._ensure_open()
        await asyncio.to_thread(self._run, None)

    async def send_mail(self, message: SmtpMessage | EmailMessage) -> EmailSendResult:
        self._ensure_open()
        try:
            envelope = (
                await asyncio.to_thread(message.envelope)
                if isinstance(message, SmtpMessage)
                else mime_envelope(
                    await materialize_attachments(message),
                    use_crlf=True,
                    allow_smtputf8=True,
                )
            )
        except (ValueError, TypeError, OSError, LookupError):
            raise SmtpError(
                "send-failed", "The SMTP message could not be prepared."
            ) from None
        self._ensure_open()
        result = await asyncio.to_thread(self._run, envelope)
        assert result is not None
        return result

    async def disconnect(self) -> None:
        self._closed = True


async def connect_smtp(
    config: SmtpConfig, *, tls_context: ssl.SSLContext | None = None
) -> SmtpClient:
    """Validate configuration and return a client whose connection opens on use."""
    return SmtpClient(config, tls_context=tls_context)
