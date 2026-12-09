"""Deliver MIME messages through the AWS SESv2 SendEmail operation."""

import asyncio
import os
from typing import Protocol

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError

from molecule_api.analytics import Analytics
from molecule_api.bonds.email_wire import MimeEnvelope, mailbox, mime_envelope
from molecule_api.bonds.private_aws import private_aws_request
from molecule_api.emails import EmailMessage, EmailSendResult, materialize_attachments
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition


class _SesClientMetadata(Protocol):
    region_name: str


class _SesClient(Protocol):
    meta: _SesClientMetadata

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
        analytics: Analytics | None = None,
    ) -> None:
        self._region = region
        self._endpoint = endpoint
        self._timeout = timeout
        self._analytics = analytics
        self._client: _SesClient | None = None
        self._setup = asyncio.Lock()

    def set_default_analytics(self, analytics: Analytics) -> None:
        if self._analytics is None:
            self._analytics = analytics

    def _track_failure(self, name: str = "SesError") -> None:
        if self._analytics is not None:
            self._analytics.track_bond_failure("emails-ses", "send", error_name=name)

    def _create_client(self) -> _SesClient:
        return boto3.session.Session().client(
            "sesv2",
            region_name=self._region or os.getenv("AWS_SES_REGION") or "us-east-1",
            endpoint_url=self._endpoint or os.getenv("AWS_SES_ENDPOINT") or None,
            config=Config(
                connect_timeout=self._timeout,
                read_timeout=self._timeout,
            ),
        )

    async def _send(self, message: MimeEnvelope, sender: str) -> tuple[dict[str, object], str]:
        async with self._setup:
            if self._client is None:
                self._client = await asyncio.to_thread(self._create_client)
            client = self._client
        result = await asyncio.to_thread(
            client.send_email,
            FromEmailAddress=sender,
            Destination={"ToAddresses": list(message.recipients)},
            Content={"Raw": {"Data": message.content}},
        )
        return result, client.meta.region_name

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        try:
            envelope = mime_envelope(await materialize_attachments(message), use_crlf=True)
            with private_aws_request():
                result, region = await self._send(envelope, mailbox(message.sender))
        except NoCredentialsError:
            self._track_failure()
            raise ApiError(
                503,
                "config.notConfigured",
                "AWS SES credentials are required for email delivery.",
            ) from None
        except ClientError as error:
            status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            if isinstance(status, int) and 300 <= status < 600:
                self._track_failure(f"SesHttp{status}")
                raise RuntimeError(f"AWS SES email request returned HTTP {status}.") from None
            self._track_failure()
            raise RuntimeError("AWS SES email request failed.") from None
        except (BotoCoreError, ValueError, OSError):
            self._track_failure()
            raise RuntimeError("AWS SES email request failed.") from None
        identifier = result.get("MessageId")
        if not isinstance(identifier, str) or not identifier:
            self._track_failure()
            raise RuntimeError("AWS SES email response did not contain a message ID.")
        domain = "email" if region == "us-east-1" else region
        message_id = identifier if "@" in identifier else f"{identifier}@{domain}.amazonses.com"
        return EmailSendResult(
            envelope.recipients,
            message_id=f"<{message_id}>",
            response=identifier,
        )

    async def close(self) -> None:
        async with self._setup:
            client, self._client = self._client, None
        if client is not None:
            await asyncio.to_thread(client.close)
