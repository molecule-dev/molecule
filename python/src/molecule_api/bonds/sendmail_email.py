"""Deliver MIME messages through a configured local sendmail executable."""

import asyncio
import os
from errno import errorcode
from signal import Signals

from molecule_api.analytics import Analytics
from molecule_api.bonds.email_wire import mime_envelope
from molecule_api.emails import EmailMessage, EmailSendResult, materialize_attachments


class SendmailEmail:
    def __init__(
        self,
        *,
        path: str | None = None,
        timeout: float | None = None,
        analytics: Analytics | None = None,
    ) -> None:
        self._path = path or os.getenv("SENDMAIL_PATH") or "/usr/sbin/sendmail"
        self._timeout = timeout
        self._analytics = analytics

    def set_default_analytics(self, analytics: Analytics) -> None:
        if self._analytics is None:
            self._analytics = analytics

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        try:
            return await self._deliver(message)
        except Exception:
            if self._analytics is not None:
                self._analytics.track_bond_failure(
                    "emails-sendmail", "send", error_name="SendmailError"
                )
            raise

    async def _deliver(self, message: EmailMessage) -> EmailSendResult:
        envelope = mime_envelope(await materialize_attachments(message), use_crlf=False)
        if any(
            address.startswith(("-", '"-'))
            for address in (envelope.sender, *envelope.recipients)
        ):
            raise ValueError("Sendmail requires valid envelope addresses.")
        try:
            process = await asyncio.create_subprocess_exec(
                self._path,
                "-i",
                "-f",
                envelope.sender,
                "--",
                *envelope.recipients,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError as error:
            code = errorcode.get(error.errno, "OS_ERROR")
            raise RuntimeError(
                f"Sendmail could not be started ({code})."
            ) from None
        stream = process.stdin
        assert stream is not None
        incomplete = False
        try:
            async with asyncio.timeout(self._timeout):
                try:
                    stream.write(envelope.content)
                    await stream.drain()
                    stream.close()
                    await stream.wait_closed()
                except (BrokenPipeError, ConnectionResetError):
                    incomplete = True
                finally:
                    stream.close()
                await process.wait()
        except (TimeoutError, asyncio.CancelledError):
            if process.returncode is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
            await process.wait()
            raise
        if process.returncode:
            if process.returncode < 0:
                signal_name = Signals(-process.returncode).name
                raise RuntimeError(f"Sendmail was terminated by {signal_name}.")
            raise RuntimeError(f"Sendmail exited with status {process.returncode}.")
        if incomplete:
            raise RuntimeError("Sendmail exited before the message was written.")
        return EmailSendResult(
            envelope.recipients,
            message_id=envelope.message_id,
            response="Messages queued for delivery",
        )
