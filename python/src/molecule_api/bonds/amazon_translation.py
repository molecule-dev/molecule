"""Amazon Translate using the AWS credential chain and protected literals."""

import asyncio
import logging
import os
from collections.abc import Mapping
from typing import Protocol, TypedDict

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError

from molecule_api.ai_translation import (
    LanguageType,
    SupportedLanguage,
    TranslatedText,
    TranslateParams,
    TranslationResult,
    TranslationUsage,
)
from molecule_api.analytics import Analytics
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.private_aws import private_aws_request
from molecule_api.bonds.translation_wire import (
    TranslationRequestError,
    char_count,
    protect_text,
    texts_of,
)
from molecule_api.secrets import SecretDefinition

logger = logging.getLogger(__name__)


class AwsCredentials(TypedDict):
    accessKeyId: str
    secretAccessKey: str


class _TranslateClient(Protocol):
    def translate_text(self, **fields: object) -> Mapping[str, object]: ...
    def list_languages(self, **fields: object) -> Mapping[str, object]: ...
    def close(self) -> None: ...


class AmazonTranslation:
    name = "amazon"
    secret_definitions = (
        SecretDefinition("AWS_ACCESS_KEY_ID", "AWS access key ID for Translate."),
        SecretDefinition(
            "AWS_SECRET_ACCESS_KEY", "AWS secret access key for Translate."
        ),
        SecretDefinition(
            "AWS_TRANSLATE_REGION",
            "AWS region for Translate.",
            required=False,
            default="us-east-1",
        ),
    )

    def __init__(
        self,
        *,
        region: str | None = None,
        endpoint: str | None = None,
        credentials: AwsCredentials | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        self._region = region
        self._endpoint = endpoint
        self._credentials = credentials.copy() if credentials is not None else None
        self._timeout = timeout_ms / 1000
        self._client: _TranslateClient | None = None
        self._setup = asyncio.Lock()
        self._characters = 0
        self._analytics: Analytics | None = None

    def set_default_analytics(self, analytics: Analytics) -> None:
        self._analytics = analytics

    def _create_client(self) -> _TranslateClient:
        region = (
            self._region
            or os.getenv("AWS_TRANSLATE_REGION")
            or os.getenv("AWS_REGION")
            or "us-east-1"
        )
        endpoint = self._endpoint or os.getenv("AWS_TRANSLATE_ENDPOINT")
        credentials = self._credentials
        return boto3.session.Session().client(
            "translate",
            region_name=region,
            endpoint_url=validate_services_url(endpoint) if endpoint else None,
            aws_access_key_id=credentials["accessKeyId"] if credentials else None,
            aws_secret_access_key=credentials["secretAccessKey"]
            if credentials
            else None,
            config=Config(
                connect_timeout=self._timeout,
                read_timeout=self._timeout,
                retries={"mode": "standard", "total_max_attempts": 3},
            ),
        )

    async def _request(
        self, action: str, fields: Mapping[str, object]
    ) -> Mapping[str, object]:
        try:
            with private_aws_request():
                async with self._setup:
                    if self._client is None:
                        self._client = await asyncio.to_thread(self._create_client)
                    client = self._client
                call = (
                    client.translate_text
                    if action == "translate"
                    else client.list_languages
                )
                return await asyncio.to_thread(call, **fields)
        except NoCredentialsError:
            raise TranslationRequestError(
                "AWS credentials are required for Amazon Translate."
            ) from None
        except ClientError as error:
            status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            detail = f" (HTTP {status})" if isinstance(status, int) else ""
            raise TranslationRequestError(
                f"Amazon Translate request failed{detail}.", status
            ) from None
        except (BotoCoreError, ValueError, OSError) as error:
            raise TranslationRequestError(
                f"Amazon Translate could not complete ({type(error).__name__})."
            ) from None

    async def translate(self, params: TranslateParams) -> TranslationResult:
        translations: list[TranslatedText] = []
        for text in texts_of(params["text"]):
            if not text:
                raise ValueError("Amazon Translate needs a non-empty text per call.")
            if len(text.encode()) > 10_000:
                raise ValueError(
                    "Amazon Translate accepts up to 10,000 bytes of text per call."
                )
            protected = protect_text(
                text, params.get("protect", ()), "amazon", markup=False
            )
            fields: dict[str, object] = {
                "Text": protected.masked,
                "SourceLanguageCode": params.get("sourceLang", "auto"),
                "TargetLanguageCode": params["targetLang"],
            }
            if params.get("formality") in ("more", "prefer_more"):
                fields["Settings"] = {"Formality": "FORMAL"}
            elif params.get("formality") in ("less", "prefer_less"):
                fields["Settings"] = {"Formality": "INFORMAL"}
            if params.get("glossaryId"):
                fields["TerminologyNames"] = [params["glossaryId"]]
            try:
                response = await self._request("translate", fields)
            except TranslationRequestError as error:
                if self._analytics is not None:
                    self._analytics.track_bond_failure(
                        "ai-translation-amazon", "translate", error
                    )
                logger.error(
                    "Amazon Translate request failed (status=%s).", error.status
                )
                raise
            translated = response.get("TranslatedText")
            language = response.get("SourceLanguageCode")
            translations.append(
                {
                    "text": protected.restore(
                        translated if isinstance(translated, str) else ""
                    ),
                    "detectedSourceLang": language
                    if isinstance(language, str)
                    else params.get("sourceLang", ""),
                }
            )
            self._characters += char_count(text)
        return {"translations": translations}

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        response = await self._request("languages", {"DisplayLanguageCode": "en"})
        values = response.get("Languages")
        languages = []
        if isinstance(values, list):
            for item in values:
                if not isinstance(item, Mapping):
                    continue
                code, name = item.get("LanguageCode"), item.get("LanguageName")
                code = code if isinstance(code, str) else ""
                languages.append(
                    {"language": code, "name": name if isinstance(name, str) else code}
                )
        return languages

    async def get_usage(self) -> TranslationUsage:
        return {"characterCount": self._characters, "characterLimit": float("inf")}

    async def close(self) -> None:
        async with self._setup:
            client, self._client = self._client, None
        if client is not None:
            await asyncio.to_thread(client.close)
