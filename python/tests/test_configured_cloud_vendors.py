"""Opt-in live checks for the configured AWS and Stripe sandbox accounts."""

import asyncio
import logging
import os
import shutil
import subprocess
from contextlib import contextmanager
from dataclasses import replace
from uuid import uuid4

import pytest

from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.kyc_stripe_identity import StripeIdentity
from molecule_api.bonds.ocr_transports import TextractOCR
from molecule_api.bonds.stripe_payments import StripePaymentError, StripePayments
from molecule_api.uploads import FileInfo


pytestmark = pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_CONFIGURED_CLOUD_VENDORS") != "1",
    reason="Configured AWS and Stripe live checks require explicit opt-in",
)


@contextmanager
def private_live_probe():
    """Keep SDK errors and provider resource identifiers out of test output."""
    original_level = logging.root.manager.disable
    logging.disable(logging.CRITICAL)
    try:
        yield
    except Exception as error:
        pytest.fail(f"Live probe failed ({type(error).__name__})", pytrace=False)
    finally:
        logging.disable(original_level)


@pytest.fixture
def aws_region(monkeypatch):
    pytest.importorskip("boto3")
    if not all(os.getenv(name) for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")):
        pytest.skip("Configured AWS credentials are unavailable")
    monkeypatch.setenv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "true")
    monkeypatch.delenv("AWS_S3_ENDPOINT", raising=False)
    monkeypatch.delenv("AWS_ENDPOINT_URL_S3", raising=False)
    monkeypatch.delenv("AWS_TRANSLATE_ENDPOINT", raising=False)
    monkeypatch.delenv("AWS_TEXTRACT_ENDPOINT", raising=False)
    return os.getenv("AWS_REGION") or "us-east-1"


@pytest.fixture
def stripe_test_key():
    key = os.getenv("STRIPE_SECRET_KEY", "")
    if not key.startswith(("sk_test_", "rk_test_")):
        pytest.skip("A configured Stripe test credential is required")
    return key


async def test_live_aws_sqs(aws_region):
    from molecule_api.bonds.sqs_queue import SQSQueues

    with private_live_probe():
        provider = SQSQueues(region=aws_region)
        name = f"codex-test-py-{uuid4().hex}"
        queue = None
        try:
            queue = await provider.create_queue(
                name, {"visibilityTimeout": 30, "messageRetentionSeconds": 60}
            )
            body = {"probe": "py-queue-roundtrip"}
            attributes = {"proof": "py-attribute"}
            identifier = await queue.send({"body": body, "attributes": attributes})
            (message,) = await queue.receive({"maxMessages": 1, "waitTimeSeconds": 10})
            assert message.id == identifier
            assert message.body == body
            assert message.attributes == attributes
            await message.ack()
            await message.ack()
        finally:
            try:
                if queue is not None:
                    await provider.delete_queue(name)
            finally:
                await provider.close()


async def test_live_aws_s3_multipart_abort(aws_region):
    from botocore.exceptions import ClientError

    from molecule_api.bonds.s3_uploads import S3Uploads, config_from_env

    if not os.getenv("AWS_S3_BUCKET"):
        pytest.skip("A configured AWS S3 bucket is required")

    class InterruptedSource(Exception):
        """Stop after sending one part and before publishing the object."""

    with private_live_probe():
        config = replace(config_from_env(), key_prefix=f"py-{uuid4().hex}-")
        provider = S3Uploads(config)
        client = provider.client
        file = upload_id = None
        finished = set()

        def capture(http_response, parsed, model, **kwargs):
            nonlocal upload_id
            finished.add((model.name, http_response.status_code))
            if model.name == "CreateMultipartUpload" and http_response.status_code == 200:
                upload_id = parsed.get("UploadId")

        client.meta.events.register("after-call.s3", capture)

        async def chunks():
            yield b"x" * (config.part_size_bytes + 1)
            raise InterruptedSource

        try:
            with pytest.raises(ClientError) as missing:
                await asyncio.to_thread(
                    client.abort_multipart_upload,
                    Bucket=config.bucket,
                    Key=f"{config.key_prefix}{uuid4()}",
                    UploadId=uuid4().hex,
                )
            assert missing.value.response["Error"]["Code"] == "NoSuchUpload"
            file = provider.upload(
                "py-probe", chunks(), FileInfo("py-partial.txt", "7bit", "text/plain")
            )
            with pytest.raises(InterruptedSource):
                await file.wait()
            assert upload_id is not None
            assert {
                ("CreateMultipartUpload", 200),
                ("UploadPart", 200),
                ("AbortMultipartUpload", 204),
            } <= finished
            with pytest.raises(ClientError) as removed:
                await asyncio.to_thread(
                    client.list_parts, Bucket=config.bucket, Key=file.id, UploadId=upload_id
                )
            assert removed.value.response["Error"]["Code"] == "NoSuchUpload"
            assert await provider.head_file(file.id) is None
            upload_id = None
        finally:
            try:
                if upload_id is not None and file is not None:
                    await asyncio.to_thread(
                        client.abort_multipart_upload,
                        Bucket=config.bucket,
                        Key=file.id,
                        UploadId=upload_id,
                    )
            finally:
                await provider.close()


async def test_live_aws_translate(aws_region):
    from molecule_api.bonds.amazon_translation import AmazonTranslation

    with private_live_probe():
        provider = AmazonTranslation(region=aws_region)
        try:
            result = await provider.translate(
                {"text": "good morning", "sourceLang": "en", "targetLang": "es"}
            )
            (translated,) = result["translations"]
            assert translated["text"] and translated["text"].lower() != "good morning"
            assert translated["detectedSourceLang"] == "en"
            languages = await provider.get_supported_languages()
            assert any(item["language"] == "es" for item in languages)
        finally:
            await provider.close()


async def test_live_aws_textract(aws_region):
    image_tool = shutil.which("magick") or shutil.which("convert")
    if image_tool is None:
        pytest.skip("ImageMagick is required to generate the live OCR sample")
    with private_live_probe():
        image = subprocess.run(
            [
                image_tool, "-size", "760x220", "xc:white", "-fill", "black",
                "-font", "DejaVu-Sans", "-pointsize", "64", "-gravity", "center",
                "-annotate", "+0+0", "CLOUD PROBE", "png:-",
            ],
            check=True,
            capture_output=True,
            env={"PATH": os.defpath},
        ).stdout
        provider = TextractOCR(region=aws_region)
        try:
            result = await provider.recognize({"data": image, "mimeType": "image/png"})
            assert "CLOUD PROBE" in result["text"]
        finally:
            await provider.close()


async def test_live_stripe_payment(stripe_test_key):
    with private_live_probe():
        provider = StripePayments(
            secret_key=stripe_test_key, endpoint="https://api.stripe.com/v1"
        )
        try:
            balance = await provider._request("/balance")
            assert balance.get("object") == "balance" and balance.get("livemode") is False
            with pytest.raises(StripePaymentError, match=r"^Stripe returned HTTP 404\.$"):
                await provider.get_checkout_session(f"cs_test_{uuid4().hex}")
            events = await provider._request("/events", query={"limit": 1})
            assert events.get("object") == "list"
            assert isinstance(events.get("has_more"), bool)
            if events["has_more"]:
                first = events["data"][0]["id"]
                page = await provider._request(
                    "/events", query={"limit": 1, "starting_after": first}
                )
                (second,) = page["data"]
                assert page.get("object") == "list" and second["id"] != first
            sessions = await provider._request("/checkout/sessions", query={"limit": 1})
            if sessions.get("data"):
                identifier = sessions["data"][0]["id"]
                checkout = await provider.get_checkout_session(identifier)
                assert checkout["id"] == identifier
        finally:
            await provider.close()


async def test_live_stripe_identity(stripe_test_key):
    with private_live_probe():
        provider = StripeIdentity(
            secret_key=stripe_test_key, api_base_url="https://api.stripe.com"
        )
        try:
            sessions = await provider._request(
                method="GET", path="/v1/identity/verification_sessions?limit=1"
            )
            assert sessions.get("object") == "list" and isinstance(sessions.get("data"), list)
            if sessions["data"]:
                identifier = sessions["data"][0]["id"]
                result = await provider.get_verification_status(identifier)
                assert result.get("status")
            else:
                with pytest.raises(VendorError) as error:
                    await provider.get_verification_status(f"vs_{uuid4().hex}")
                assert error.value.status == 404
        finally:
            await provider.close()
