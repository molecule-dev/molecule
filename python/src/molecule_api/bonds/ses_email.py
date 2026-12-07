"""Deliver MIME messages through the AWS SESv2 SendEmail operation."""

import asyncio
import logging
import os
from contextvars import ContextVar
from typing import Protocol

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError

from molecule_api.bonds.email_wire import MimeEnvelope, mime_envelope
from molecule_api.emails import EmailMessage, EmailSendResult
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition

_private_request = ContextVar("molecule_private_ses_request", default=False)
_SDK_LOGGERS = (
    "boto3.resources.action",
    "botocore.auth",
    "botocore.client",
    "botocore.credentials",
    "botocore.endpoint",
    "botocore.hooks",
    "botocore.httpsession",
    "botocore.parsers",
    "botocore.regions",
    "botocore.retries.standard",
    "botocore.utils",
    "urllib3.connectionpool",
)


def _outside_private_request(record: logging.LogRecord) -> bool:
    return not _private_request.get()


class _SesClient(Protocol):
    def send_email(self, **fields: object) -> dict[str, object]: ...

    def close(self) -> None: ...


class SESEmail:
    secret_definitions = (
        SecretDefinition(
            "AWS_ACCESS_KEY_ID", "AWS access key ID for SES.", required=False
        ),
        SecretDefinition(
            "AWS_SECRET_ACCESS_KEY", "AWS secret access key for SES.", required=False
        ),
        SecretDefinition("AWS_SES_REGION", "AWS region for SES.", required=False),
    )

    def __init__(
        self,
        *,
        region: str | None = None,
        endpoint: str | None = None,
        timeout: float = 10,
    ) -> None:
        self._region = region
        self._endpoint = endpoint
        self._timeout = timeout
        self._client: _SesClient | None = None
        self._setup = asyncio.Lock()
        for name in _SDK_LOGGERS:
            logging.getLogger(name).addFilter(_outside_private_request)

    def _create_client(self) -> _SesClient:
        return boto3.client(
            "sesv2",
            region_name=self._region or os.getenv("AWS_SES_REGION") or "us-east-1",
            endpoint_url=self._endpoint or os.getenv("AWS_SES_ENDPOINT") or None,
            config=Config(
                connect_timeout=self._timeout,
                read_timeout=self._timeout,
                retries={"total_max_attempts": 1},
            ),
        )

    async def _send(self, message: MimeEnvelope) -> dict:
        async with self._setup:
            if self._client is None:
                self._client = await asyncio.to_thread(self._create_client)
            client = self._client
        return await asyncio.to_thread(
            client.send_email,
            FromEmailAddress=message.sender,
            Destination={"ToAddresses": list(message.recipients)},
            Content={"Raw": {"Data": message.content}},
        )

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        envelope = mime_envelope(message, use_crlf=True)
        context = _private_request.set(True)
        try:
            result = await self._send(envelope)
        except NoCredentialsError:
            raise ApiError(
                503,
                "config.notConfigured",
                "AWS SES credentials are required for email delivery.",
            ) from None
        except ClientError as error:
            status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            error_message = (
                f"AWS SES email request returned HTTP {status}."
                if isinstance(status, int)
                else "AWS SES email request failed."
            )
            raise RuntimeError(error_message) from None
        except (BotoCoreError, ValueError, OSError) as error:
            raise RuntimeError(
                f"AWS SES email request failed ({type(error).__name__})."
            ) from None
        finally:
            _private_request.reset(context)
        identifier = result.get("MessageId")
        return EmailSendResult(
            envelope.recipients,
            message_id=identifier
            if isinstance(identifier, str)
            else envelope.message_id,
        )

    async def close(self) -> None:
        async with self._setup:
            client, self._client = self._client, None
        if client is not None:
            await asyncio.to_thread(client.close)
