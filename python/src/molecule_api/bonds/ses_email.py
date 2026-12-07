"""Deliver MIME messages through the AWS SESv2 SendEmail operation."""

import asyncio
import os
from typing import Protocol

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError

from molecule_api.bonds.email_wire import MimeEnvelope, mime_envelope
from molecule_api.bonds.private_aws import private_aws_request
from molecule_api.emails import EmailMessage, EmailSendResult, materialize_attachments
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition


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

    def _create_client(self) -> _SesClient:
        return boto3.session.Session().client(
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
        envelope = mime_envelope(await materialize_attachments(message), use_crlf=True)
        try:
            with private_aws_request():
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
