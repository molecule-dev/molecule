"""Verify app-scoped image generation and the OpenAI and Molecule protocols."""

import json
import logging
import os
import shutil
import subprocess
from base64 import b64encode
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.ai import AI
from molecule_api.ai_image_generation import (
    AIImageGeneration,
    ImageEditingProvider,
    ImageGenerationError,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.minimax_images import MiniMaxImageError, MiniMaxImageGeneration
from molecule_api.bonds.molecule_images import MoleculeImageGeneration
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.openai_images import OpenAIImageGeneration, normalize_size
from molecule_api.bonds.stability_images import StabilityImageGeneration, closest_aspect
from molecule_api.bonds.vllm_omni_images import (
    MINIMAX_H3_IMAGE_MODEL,
    VllmOmniImageError,
    VllmOmniImageGeneration,
    nearest_minimax_h3_image_size,
    nearest_qwen_image_size,
    transparent_prompt,
)
from molecule_api.http import ApiError
from molecule_api.image_generation_pipeline import (
    ImageGenerationPipeline,
    apply_style_to_prompt,
    default_resolve_model,
)


@pytest.fixture
def image_receiver():
    key = uuid4().hex
    calls = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            content_type = self.headers.get("Content-Type", "")
            authenticated = self.headers.get("Authorization") == f"Bearer {key}"
            if content_type.startswith("multipart/form-data"):
                message = BytesParser(policy=policy.default).parsebytes(
                    f"Content-Type: {content_type}\r\n\r\n".encode() + raw
                )
                form = {}
                for part in message.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    item = (
                        part.get_filename(),
                        part.get_content_type(),
                        part.get_payload(decode=True),
                    )
                    if name in form:
                        existing = form[name]
                        form[name] = (
                            [*existing, item]
                            if isinstance(existing, list)
                            else [existing, item]
                        )
                    else:
                        form[name] = item
                body = form
            else:
                body = json.loads(raw)
            status = 200
            reply_type, result_seed = "application/json", None
            calls.append((self.path, authenticated, body))
            if not authenticated:
                status, response = 401, {"error": key}
            elif self.path.startswith("/mini/v1/images/"):
                if body["prompt"] == "failure":
                    response = {"data": [{"error": {"code": 701, "message": key}}]}
                elif body["prompt"] == "unavailable":
                    status, response = (
                        503,
                        {"error": {"code": "ENGINE_NOT_READY", "message": key}},
                    )
                else:
                    response = {
                        "data": [
                            {
                                "url": "https://images.example/result",
                                "revised_prompt": "Composition",
                            },
                            {"error": {"code": 701, "message": key}},
                        ]
                    }
            elif self.path.startswith("/omni/v1/images/"):
                if body.get("prompt") == "unavailable":
                    status, response = (
                        503,
                        {"error": {"code": "ENGINE_NOT_READY", "message": key}},
                    )
                else:
                    response = {
                        "data": [
                            {"b64_json": "cG5n", "revised_prompt": "VLLM rendering"}
                        ]
                    }
            elif self.path == "/v1/images/edits":
                response = {
                    "data": [
                        {"b64_json": "ZWRpdA==", "revised_prompt": "Updated image"}
                    ]
                }
            elif self.path == "/v1/images/generations":
                if (
                    body["prompt"] == "retry"
                    and sum(call[2].get("prompt") == "retry" for call in calls) == 1
                ):
                    status, response = 503, {"error": {"message": key}}
                elif body["prompt"] == "refused":
                    status, response = 403, {"error": {"message": key}}
                elif body["prompt"] == "malformed":
                    response = {"data": {}}
                elif body["model"].startswith("gpt-image"):
                    response = {
                        "data": [{"b64_json": "cG5n", "revised_prompt": "Studio scene"}]
                    }
                else:
                    response = {"data": [{"url": "https://images.example/fixture.png"}]}
            elif self.path == "/api/v1/services/image-generation/generate":
                if body["prompt"] == "quota":
                    status, response = (
                        429,
                        {"error": key, "errorKey": "broker.error.rateLimited"},
                    )
                elif body["prompt"] == "refused":
                    status, response = (
                        400,
                        {
                            "error": key,
                            "errorKey": "hostedServices.error.contentFlagged",
                        },
                    )
                else:
                    response = {
                        "model": body.get("model", "gpt-image-1.5"),
                        "images": [
                            {
                                "base64": "cG5n",
                                "url": "https://images.example/private-signed-asset",
                                "revisedPrompt": "First-party rendering",
                                "seed": 71,
                            }
                        ],
                    }
            elif self.path.startswith("/v2beta/stable-image/"):
                if (
                    body.get("prompt", (None, None, None))[-1] == b"try again"
                    and sum(
                        path == self.path
                        and entry.get("prompt", (None, None, None))[-1] == b"try again"
                        for path, _, entry in calls
                    )
                    == 1
                ):
                    status, response = 502, {"message": key}
                elif body["output_format"][-1] == b"webp":
                    reply_type, result_seed = "image/webp", "31"
                    response = b"webp bytes"
                else:
                    response = {
                        "image": "cG5n",
                        "seed": int(body.get("seed", (None, None, b"29"))[-1]),
                    }
            else:
                status, response = 404, {}
            data = (
                response
                if isinstance(response, bytes)
                else json.dumps(response).encode()
            )
            self.send_response(status)
            self.send_header("Content-Type", reply_type)
            if result_seed:
                self.send_header("X-Seed", result_seed)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Retry-After", "0")
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, calls
        finally:
            server.shutdown()
            thread.join(timeout=5)


def test_image_bond_is_app_scoped_and_optional_operations_are_detectable():
    first, second = AIImageGeneration(BondRegistry()), AIImageGeneration(BondRegistry())
    assert first.get_provider() is None
    with pytest.raises(LookupError, match="No provider bonded"):
        first.require_provider()
    direct = OpenAIImageGeneration(api_key="")
    hosted = MoleculeImageGeneration(api_key="")
    first.set_provider(direct)
    assert first.has_provider() and first.require_provider() is direct
    assert second.get_provider() is None
    assert isinstance(direct, ImageEditingProvider) and not isinstance(
        hosted, ImageEditingProvider
    )


async def test_stability_generation_transformation_and_upscale(image_receiver):
    url, key, calls = image_receiver
    stability = StabilityImageGeneration(api_key=key, base_url=url)
    try:
        result = await stability.generate(
            {
                "prompt": "try again",
                "model": "sd3.5-medium",
                "width": 640,
                "height": 448,
                "count": 2,
                "seed": 24,
                "steps": 12,
                "guidanceScale": 0.5,
                "negativePrompt": "blur",
            }
        )
        assert result == {
            "model": "sd3.5-medium",
            "images": [
                {
                    "base64": "cG5n",
                    "data": b"png",
                    "seed": seed,
                    "mimeType": "image/png",
                }
                for seed in (24, 25)
            ],
        }
        assert [int(body["seed"][-1]) for _, _, body in calls] == [24, 24, 25]
        path, auth, body = calls[-1]
        assert path.endswith("/generate/sd3") and auth
        assert {
            field: body[field][-1]
            for field in ("width", "height", "steps", "cfg_scale", "negative_prompt")
        } == {
            "width": b"640",
            "height": b"448",
            "steps": b"12",
            "cfg_scale": b"0.5",
            "negative_prompt": b"blur",
        }
        assert closest_aspect(1600, 900) == "16:9"
        await stability.generate(
            {
                "prompt": "Fixture",
                "model": "core",
                "width": 1600,
                "height": 900,
                "stylePreset": "anime",
                "steps": 3,
            }
        )
        assert calls[-1][0].endswith("/generate/core")
        assert (
            calls[-1][2]["aspect_ratio"][-1] == b"16:9"
            and calls[-1][2]["style_preset"][-1] == b"anime"
        )
        assert "steps" not in calls[-1][2]
        await stability.generate(
            {"prompt": "Fixture", "model": "ultra", "aspectRatio": "3:2"}
        )
        assert (
            calls[-1][0].endswith("/generate/ultra")
            and calls[-1][2]["aspect_ratio"][-1] == b"3:2"
        )

        changed = await stability.image_to_image(
            {
                "prompt": "Refine the outline",
                "image": "c291cmNl",
                "strength": 0,
                "negativePrompt": "blur",
            }
        )
        assert changed["model"] == "sd3.5-large"
        form = calls[-1][2]
        assert (
            form["mode"][-1] == b"image-to-image"
            and form["strength"][-1] == b"0"
            and form["image"][-1] == b"source"
        )
        result = await stability.upscale(
            {
                "image": b"original",
                "outputFormat": "webp",
                "height": 2048,
                "prompt": "Enhance the outline",
            }
        )
        assert result == {
            "model": "upscale-conservative",
            "images": [{"data": b"webp bytes", "mimeType": "image/webp", "seed": 31}],
        }
        assert (
            calls[-1][0].endswith("/upscale/conservative")
            and calls[-1][2]["height"][-1] == b"2048"
        )
    finally:
        await stability.close()


@pytest.mark.parametrize(
    ("size", "model", "expected"),
    [
        ("auto", "gpt-image-1", "auto"),
        ("1024x1792", "gpt-image-1.5", "1024x1536"),
        ("3200x1000", "dall-e-3", "1792x1024"),
        ("invalid", "gpt-image-1", "1024x1024"),
        ("256x256", "dall-e-2", "256x256"),
    ],
)
def test_openai_model_size_normalization(size, model, expected):
    assert normalize_size(size, model) == expected


async def test_openai_generation_editing_and_private_retries(image_receiver, caplog):
    url, key, calls = image_receiver
    images = OpenAIImageGeneration(api_key=key, base_url=f"{url}/v1")
    caplog.set_level(logging.DEBUG)
    try:
        result = await images.generate(
            {"prompt": "retry", "style": "natural", "size": "1920x1080"}
        )
        assert result == {
            "images": [{"base64": "cG5n", "revisedPrompt": "Studio scene"}],
            "model": "gpt-image-1",
        }
        expected = {
            "model": "gpt-image-1",
            "prompt": "retry",
            "n": 1,
            "size": "1536x1024",
            "output_format": "png",
        }
        assert calls[:2] == [("/v1/images/generations", True, expected)] * 2
        result = await images.generate(
            {
                "prompt": "Still life",
                "model": "dall-e-3",
                "responseFormat": "base64",
                "quality": "hd",
            }
        )
        assert result["images"][0]["url"] == "https://images.example/fixture.png"
        assert (
            calls[-1][2]["response_format"] == "b64_json"
            and calls[-1][2]["quality"] == "hd"
        )

        result = await images.edit(
            {
                "prompt": "Add another object",
                "image": b"source",
                "mask": "bWFzaw",
                "n": 2,
                "size": "1024x1024",
                "images": [b"extra"],
            }
        )
        assert result["images"] == [
            {"base64": "ZWRpdA==", "revisedPrompt": "Updated image"}
        ]
        path, authenticated, body = calls[-1]
        assert path == "/v1/images/edits" and authenticated
        assert body["image"] == ("image.png", "image/png", b"source")
        assert body["mask"] == ("mask.png", "image/png", b"mask")
        assert body["n"][-1] == b"2" and set(body) == {
            "model",
            "prompt",
            "image",
            "n",
            "size",
            "mask",
        }
        with pytest.raises(ImageGenerationError, match="HTTP 403") as error:
            await images.generate({"prompt": "refused"})
        assert error.value.status == 403 and key not in str(error.value) + caplog.text
        with pytest.raises(ImageGenerationError, match="omitted the image list"):
            await images.generate({"prompt": "malformed"})
    finally:
        await images.close()


async def test_molecule_image_limits_key_diagnostics_and_portable_output(
    image_receiver,
):
    base, key, calls = image_receiver
    url = f"{base}/api/v1/services"
    hosted = MoleculeImageGeneration(api_key=key, services_url=url)
    for request, status in (
        ({"prompt": " "}, 400),
        ({"prompt": "🙂" * 1001}, 413),
        ({"prompt": "ok", "n": 5}, 400),
        ({"prompt": "ok", "model": "unsupported"}, 400),
        ({"prompt": "ok", "size": "300x400"}, 400),
        ({"prompt": "ok", "quality": "auto"}, 400),
    ):
        with pytest.raises(MoleculeServiceError) as error:
            await hosted.generate(request)
        assert error.value.status == status
    assert calls == []
    request = {
        "prompt": "A studio scene",
        "n": 4,
        "model": "gpt-image-1-mini",
        "size": "1024x1536",
        "quality": "low",
    }
    result = await hosted.generate(
        {**request, "style": "natural", "responseFormat": "url"}
    )
    assert result == {
        "images": [
            {"base64": "cG5n", "revisedPrompt": "First-party rendering", "seed": 71}
        ],
        "model": "gpt-image-1-mini",
    }
    assert calls == [("/api/v1/services/image-generation/generate", True, request)]
    for prompt, status, code in (
        ("quota", 429, "broker.error.rateLimited"),
        ("refused", 400, "hostedServices.error.contentFlagged"),
    ):
        with pytest.raises(MoleculeServiceError) as failure:
            await hosted.generate({"prompt": prompt})
        assert (failure.value.status, failure.value.error_key) == (status, code)
        assert key not in str(failure.value)
    with pytest.raises(MoleculeServiceError, match="Set MOLECULE_API_KEY"):
        await MoleculeImageGeneration(api_key="", services_url=url).generate(
            {"prompt": "A scene"}
        )


@pytest.mark.parametrize("package", ["molecule", "openai", "stability"])
async def test_image_generation_matches_original_wire_and_results(
    package, image_receiver, run_original_provider
):
    base, key, calls = image_receiver
    if package == "molecule":
        url = f"{base}/api/v1/services/"
        config = {"servicesUrl": url}
        images = MoleculeImageGeneration(api_key=key, services_url=url)
        cases = [
            ("generate", {"prompt": ""}),
            ("generate", {"prompt": "🙂" * 1001}),
            ("generate", {"prompt": "Studio", "n": 1.5}),
            ("generate", {"prompt": "Studio", "model": "unsupported"}),
            ("generate", {"prompt": "Studio", "size": "512x512"}),
            ("generate", {"prompt": "Studio", "quality": "auto"}),
            ("generate", {"prompt": "Studio"}),
            (
                "generate",
                {
                    "prompt": "  Illustrate a pear  ",
                    "model": "gpt-image-1-mini",
                    "size": "1024x1536",
                    "n": 4,
                    "quality": "low",
                    "responseFormat": "url",
                    "style": "natural",
                },
            ),
            ("generate", {"prompt": "quota"}),
            ("generate", {"prompt": "refused"}),
        ]
    elif package == "openai":
        config = {"baseUrl": base, "defaultSize": "1024x1792", "defaultQuality": "high"}
        images = OpenAIImageGeneration(
            api_key=key, base_url=base, default_size="1024x1792", default_quality="high"
        )
        cases = [
            ("generate", {"prompt": "retry", "style": "natural"}),
            (
                "generate",
                {"prompt": "Studio", "size": "auto", "responseFormat": "url", "n": 2},
            ),
            (
                "generate",
                {
                    "prompt": "Landscape",
                    "model": "dall-e-3",
                    "size": "3000x2000",
                    "quality": "hd",
                    "responseFormat": "base64",
                },
            ),
            (
                "generate",
                {
                    "prompt": "Reflected sky",
                    "model": "dall-e-3",
                    "responseFormat": "url",
                },
            ),
            (
                "edit",
                {
                    "prompt": "Add an object",
                    "image": "c291cmNl",
                    "mask": "bWFzaw==",
                    "n": 2,
                    "size": "1024x1024",
                },
            ),
            ("edit", {"prompt": "Improve the lighting", "image": "c291cmNl"}),
            ("generate", {"prompt": "refused"}),
            ("generate", {"prompt": "malformed"}),
        ]
    else:
        config = {"baseUrl": base}
        images = StabilityImageGeneration(api_key=key, base_url=base)
        cases = [
            (
                "generate",
                {
                    "prompt": "try again",
                    "model": "sd3.5-medium",
                    "width": 640,
                    "height": 448,
                    "count": 2,
                    "seed": 24,
                    "steps": 12,
                    "guidanceScale": 0.5,
                    "negativePrompt": "blur",
                },
            ),
            (
                "generate",
                {
                    "prompt": "Studio",
                    "model": "core",
                    "width": 1600,
                    "height": 900,
                    "stylePreset": "anime",
                    "steps": 3,
                },
            ),
            ("generate", {"prompt": "Studio", "model": "ultra", "aspectRatio": "3:2"}),
            (
                "imageToImage",
                {
                    "prompt": "Refine the outline",
                    "image": "c291cmNl",
                    "strength": 0,
                    "negativePrompt": "blur",
                },
            ),
            (
                "upscale",
                {
                    "image": "b3JpZ2luYWw=",
                    "height": 2048,
                    "prompt": "Enhance the outline",
                    "outputFormat": "webp",
                },
            ),
        ]

    reference = await run_original_provider(
        f"bonds/ai-image-generation/{package}",
        """
        const images = provider.createProvider({...data.config, apiKey: data.key});
        const results = [];
        for (const [method, input] of data.cases) {
          try { results.push({result: await images[method](input)}); }
          catch (error) {
            results.push({rejected: true, status: error.status ?? null, key: error.errorKey ?? null});
          }
        }
        process.stdout.write(JSON.stringify(results, (_key, value) =>
          value?.type === 'Buffer' ? Buffer.from(value.data).toString('base64') : value));
        """,
        {"config": config, "key": key, "cases": cases},
        fixtures=(os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"),),
    )
    original_calls = list(calls)
    calls.clear()
    actual = []
    try:
        for method, params in cases:
            try:
                python_method = "image_to_image" if method == "imageToImage" else method
                result = await getattr(images, python_method)(params)
                for image in result["images"]:
                    if "data" in image:
                        image["data"] = b64encode(image["data"]).decode()
                actual.append({"result": result})
            except ImageGenerationError as error:
                assert key not in str(error)
                actual.append({"rejected": True, "status": None, "key": None})
            except MoleculeServiceError as error:
                assert key not in str(error)
                actual.append(
                    {"rejected": True, "status": error.status, "key": error.error_key}
                )
    finally:
        if package != "molecule":
            await images.close()
    assert calls == original_calls and all(
        authenticated for _, authenticated, _ in calls
    )
    assert actual == reference


async def test_image_generation_pipeline_dispatch_and_graceful_fallbacks(
    image_receiver,
):
    url, key, calls = image_receiver
    bonds = BondRegistry()
    pipeline = ImageGenerationPipeline(bonds)
    assert await pipeline.run_image_generation({"prompt": "Fixture"}) == {
        "imageUrl": None,
        "revisedPrompt": None,
        "status": "queued",
        "error": None,
    }
    assert await pipeline.enhance_prompt({"prompt": "Fixture"}) == {
        "text": "Fixture",
        "enhanced": False,
    }
    assert default_resolve_model("reverie-print", "openai") == "dall-e-3"
    assert default_resolve_model("not-a-model", "local") is None
    assert apply_style_to_prompt("Fixture", "  ") == "Fixture"
    direct = OpenAIImageGeneration(api_key=key, base_url=url)
    AIImageGeneration(bonds).set_provider(direct)
    try:
        output = await pipeline.run_image_generation(
            {
                "prompt": "Fixture",
                "stylePromptModifier": "   soft light ",
                "model": "reverie-print",
                "resolveModel": lambda model, provider: "gpt-image-1",
            }
        )
        assert output == {
            "imageUrl": "data:image/png;base64,cG5n",
            "revisedPrompt": "Studio scene",
            "status": "succeeded",
            "error": None,
        }
        assert calls[-1][2]["prompt"] == "Fixture, soft light"
        failed = await pipeline.run_image_generation({"prompt": "refused"})
        assert failed["status"] == "failed" and "HTTP 403" in failed["error"]

        class PromptFixture:
            name = "fixture"

            async def chat(self, options):
                assert (
                    options["system"] == "Keep it short" and options["maxTokens"] == 20
                )
                yield {"type": "text", "content": "  A portable studio"}
                yield {"type": "text", "content": " with soft light.  "}
                if options["temperature"] == 0:
                    yield {"type": "error", "message": "hidden"}

        AI(bonds).set_provider("fixture", PromptFixture())
        request = {
            "prompt": "Fixture",
            "providerName": "fixture",
            "maxTokens": 20,
            "system": "Keep it short",
        }
        assert await pipeline.enhance_prompt(request) == {
            "text": "A portable studio with soft light.",
            "enhanced": True,
        }
        assert await pipeline.enhance_prompt({**request, "temperature": 0}) == {
            "text": "Fixture",
            "enhanced": False,
        }
    finally:
        await direct.close()


@pytest.mark.parametrize(
    ("key", "factory"),
    [
        ("OPENAI_API_KEY", OpenAIImageGeneration),
        ("MOLECULE_API_KEY", MoleculeImageGeneration),
        ("MINIMAX_API_KEY", MiniMaxImageGeneration),
        ("STABILITY_API_KEY", StabilityImageGeneration),
        ("VLLM_OMNI_BASE_URL", VllmOmniImageGeneration),
    ],
)
async def test_image_generation_live_when_configured(key, factory):
    if not os.getenv(key):
        pytest.skip(f"{key} is unavailable")
    provider = factory()
    try:
        result = await provider.generate(
            {
                "prompt": "A small ceramic sphere on a plain background",
                "n": 1,
                "quality": "low",
                "responseFormat": "base64",
            }
        )
        assert len(result["images"]) == 1 and result["images"][0]["base64"]
    finally:
        if isinstance(provider, (OpenAIImageGeneration, StabilityImageGeneration)):
            await provider.close()


async def test_minimax_references_partial_failures_and_no_retries(
    image_receiver, monkeypatch, caplog
):
    base, key, calls = image_receiver
    monkeypatch.delenv("MINIMAX_API_KEY", raising=False)
    adapter = MiniMaxImageGeneration(
        base_url=f"{base}/mini/v1", disable_prompt_enhanced=True
    )
    with pytest.raises(ApiError) as missing:
        await adapter.generate({"prompt": "Fixture"})
    assert missing.value.key == "config.notConfigured"
    monkeypatch.setenv("MINIMAX_API_KEY", key)
    inputs = {
        "image": " mm_file://reference-id ",
        "images": [
            "https://images.example/input",
            b"\xff\xd8\xffjpeg",
            "data:image/png;base64,cG5n",
        ],
        "prompt": "Compose aligned examples",
        "size": " 640x512 ",
        "responseFormat": "base64",
        "n": 2,
    }
    result = await adapter.edit(inputs)
    assert result == {
        "images": [
            {"url": "https://images.example/result", "revisedPrompt": "Composition"}
        ],
        "model": "MiniMax-H3-Image",
    }
    path, auth, payload = calls[-1]
    assert path == "/mini/v1/images/edits" and auth
    assert payload == {
        "model": "MiniMax-H3-Image",
        "prompt": inputs["prompt"],
        "n": 2,
        "size": "640x512",
        "disable_prompt_enhanced": True,
        "response_format": "b64_json",
        "images": [
            {"image_url": "mm_file://reference-id"},
            {"image_url": "https://images.example/input"},
            {"image_url": "data:image/jpeg;base64,/9j/anBlZw=="},
            {"image_url": "data:image/png;base64,cG5n"},
        ],
    }
    assert "failed image items" in caplog.text and key not in caplog.text
    for invalid in (
        {"mask": b"mask"},
        {"images": [b"more"] * 16},
        {"size": "landscape"},
        {"model": "other"},
        {"n": 11},
    ):
        with pytest.raises(MiniMaxImageError) as error:
            await adapter.edit({**inputs, **invalid})
        assert error.value.status == 400
    assert len(calls) == 1
    with pytest.raises(MiniMaxImageError) as failed:
        await adapter.generate({"prompt": "failure", "size": "auto", "quality": "high"})
    assert (failed.value.status, failed.value.code) == (502, "701") and key not in str(
        failed.value
    )
    assert "size" not in calls[-1][2] and "quality" not in calls[-1][2]
    with pytest.raises(MiniMaxImageError) as unavailable:
        await adapter.generate({"prompt": "unavailable"})
    assert (unavailable.value.status, unavailable.value.code) == (
        503,
        "ENGINE_NOT_READY",
    )
    assert len(calls) == 3


async def test_vllm_omni_diffusion_edits_and_native_h3_controls(
    image_receiver, monkeypatch
):
    url, key, calls = image_receiver
    monkeypatch.delenv("VLLM_OMNI_BASE_URL", raising=False)
    monkeypatch.delenv("VLLM_OMNI_MODEL", raising=False)
    adapter = VllmOmniImageGeneration(api_key=key)
    with pytest.raises(ApiError, match="VLLM_OMNI_BASE_URL"):
        await adapter.generate({"prompt": "Fixture"})
    monkeypatch.setenv("VLLM_OMNI_BASE_URL", f"{url}/omni/v1/")
    result = await adapter.generate_image(
        {
            "prompt": "A small desk",
            "negativePrompt": "blur",
            "width": 1920,
            "height": 1080,
            "guidanceScale": 1.3,
            "steps": 22,
            "seed": 0,
        }
    )
    assert result["images"][0] == {
        "base64": "cG5n",
        "mimeType": "image/png",
        "revisedPrompt": "VLLM rendering",
        "seed": 0,
    }
    assert calls[-1] == (
        "/omni/v1/images/generations",
        True,
        {
            "model": "Qwen/Qwen-Image-2.1",
            "prompt": "A small desk",
            "n": 1,
            "size": "2752x1536",
            "response_format": "b64_json",
            "seed": 0,
            "negative_prompt": "blur",
            "num_inference_steps": 22,
            "true_cfg_scale": 1.3,
        },
    )
    await adapter.edit(
        {
            "image": b"\xff\xd8\xffsample",
            "images": ["data:image/png;base64,cG5n"],
            "mask": b"mask",
            "prompt": "Blend",
            "size": "1600x900",
        }
    )
    path, auth, form = calls[-1]
    assert path == "/omni/v1/images/edits" and auth
    assert form["image"] == [
        ("image-0.jpg", "image/jpeg", b"\xff\xd8\xffsample"),
        ("image-1.png", "image/png", b"png"),
    ]
    assert (
        form["mask_image"] == ("mask.png", "image/png", b"mask")
        and form["size"][-1] == b"2752x1536"
    )
    result = await adapter.image_to_image(
        {
            "image": b"input",
            "prompt": "Refine",
            "model": "custom",
            "strength": 0.1,
            "steps": 2,
            "guidanceScale": 1.2,
            "outputFormat": "webp",
        }
    )
    assert result["images"][0]["mimeType"] == "image/webp"
    assert (
        calls[-1][2]["guidance_scale"][-1] == b"1.2" and "strength" not in calls[-1][2]
    )
    await adapter.generate_image(
        {
            "prompt": "Fixture",
            "model": MINIMAX_H3_IMAGE_MODEL,
            "steps": 6,
            "guidanceScale": 1,
        }
    )
    assert (
        calls[-1][2]["size"] == "4096x4096"
        and "num_inference_steps" not in calls[-1][2]
    )
    with pytest.raises(VllmOmniImageError, match="six steps"):
        await adapter.generate_image(
            {"prompt": "Fixture", "model": MINIMAX_H3_IMAGE_MODEL, "steps": 7}
        )
    with pytest.raises(VllmOmniImageError, match="masked"):
        await adapter.edit(
            {
                "image": b"input",
                "mask": b"mask",
                "prompt": "Fixture",
                "model": MINIMAX_H3_IMAGE_MODEL,
            }
        )
    with pytest.raises(VllmOmniImageError, match="10 reference"):
        await adapter.edit(
            {"image": b"input", "images": [b"ref"] * 10, "prompt": "Fixture"}
        )
    assert len(calls) == 4
    with pytest.raises(VllmOmniImageError) as unavailable:
        await adapter.generate({"prompt": "unavailable"})
    assert (unavailable.value.status, unavailable.value.code) == (
        503,
        "ENGINE_NOT_READY",
    )
    assert len(calls) == 5 and key not in str(unavailable.value)


@pytest.mark.parametrize("package", ["minimax", "vllm-omni"])
async def test_native_image_model_providers_match_original_transport(
    package, image_receiver, run_original_provider
):
    url, key, calls = image_receiver
    if package == "minimax":
        base = f"{url}/mini/v1"
        config = {"baseUrl": base, "disablePromptEnhanced": True}
        adapter = MiniMaxImageGeneration(
            api_key=key, base_url=base, disable_prompt_enhanced=True
        )
        image = {
            "image": " mm_file://reference-id ",
            "images": ["https://images.example/input", "data:image/png;base64,cG5n"],
            "prompt": "Two references",
            "size": " 640x512 ",
            "responseFormat": "base64",
            "n": 2,
        }
        cases = [
            (
                "generate",
                {
                    "prompt": "Still life",
                    "model": "MiniMax-H3-Image-Highspeed",
                    "responseFormat": "url",
                },
            ),
            ("edit", image),
            ("edit", {**image, "mask": "bWFzaw=="}),
            ("edit", {**image, "images": ["cG5n"] * 16}),
            ("edit", {**image, "size": "landscape"}),
            ("generate", {"prompt": "failure", "size": "auto", "quality": "high"}),
            ("generate", {"prompt": "unavailable"}),
        ]
    else:
        base = f"{url}/omni/v1/"
        config = {"baseUrl": base}
        adapter = VllmOmniImageGeneration(api_key=key, base_url=base)
        cases = [
            (
                "generate",
                {"prompt": "Studio", "size": "1920x1080", "responseFormat": "url"},
            ),
            (
                "generateImage",
                {
                    "prompt": "A small desk",
                    "negativePrompt": "blur",
                    "width": 1920,
                    "height": 1080,
                    "guidanceScale": 1.3,
                    "steps": 22,
                    "seed": 0,
                },
            ),
            (
                "edit",
                {
                    "image": "data:image/jpeg;base64,/9j/c2FtcGxl",
                    "images": ["data:image/png;base64,cG5n"],
                    "mask": "bWFzaw==",
                    "prompt": "Blend",
                    "size": "1600x900",
                },
            ),
            (
                "imageToImage",
                {
                    "image": "aW5wdXQ=",
                    "prompt": "Refine",
                    "model": "custom",
                    "strength": 0.1,
                    "steps": 2,
                    "guidanceScale": 1.2,
                    "outputFormat": "webp",
                },
            ),
            (
                "generateImage",
                {
                    "prompt": "Studio",
                    "model": MINIMAX_H3_IMAGE_MODEL,
                    "steps": 6,
                    "guidanceScale": 1,
                },
            ),
            (
                "generateImage",
                {"prompt": "Studio", "model": MINIMAX_H3_IMAGE_MODEL, "steps": 7},
            ),
            (
                "edit",
                {
                    "image": "aW5wdXQ=",
                    "mask": "bWFzaw==",
                    "prompt": "Masked",
                    "model": MINIMAX_H3_IMAGE_MODEL,
                },
            ),
            ("generate", {"prompt": "unavailable"}),
        ]
    reference = await run_original_provider(
        f"bonds/ai-image-generation/{package}",
        """
        const model = provider.createProvider({...data.config,apiKey:data.key});
        const results = [];
        for (const [method, args] of data.cases) {
          try { results.push(await model[method](args)); }
          catch (error) { results.push({rejected:true,status:error.code ? error.status : null,code:error.code ?? null}); }
        }
        process.stdout.write(JSON.stringify(results));
        """,
        {"config": config, "key": key, "cases": cases},
        fixtures=(os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"),),
    )
    expected_wire = calls.copy()
    calls.clear()
    actual = []
    methods = {"generateImage": "generate_image", "imageToImage": "image_to_image"}
    for method, params in cases:
        try:
            actual.append(await getattr(adapter, methods.get(method, method))(params))
        except (MiniMaxImageError, VllmOmniImageError) as error:
            assert key not in str(error)
            actual.append(
                {
                    "rejected": True,
                    "status": error.status if error.code else None,
                    "code": error.code,
                }
            )
    assert calls == expected_wire
    assert actual == reference


def test_vllm_native_sizes_and_alpha_prompt_match_typescript():
    node = shutil.which("node")
    folder = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-image-generation/vllm-omni/src"
    )
    if node is None or not folder.is_dir():
        pytest.skip("Node and the original vLLM-Omni model helpers are required")
    sizes = [
        "auto",
        "0x17",
        "1920x1080",
        "1024x1024",
        " 300x2700 ",
        "720x480",
        "5000x600",
    ]
    prompt = " A simple gray mug in profile... "
    script = """
      const { nearestQwenImage21Size, transparentPrompt } = await import(process.argv[1]);
      const { nearestMinimaxH3ImageSize } = await import(process.argv[2]);
      const [sizes, text] = JSON.parse(process.argv[3]);
      console.log(JSON.stringify([sizes.map(x => [nearestQwenImage21Size(x), nearestMinimaxH3ImageSize(x)]), transparentPrompt(text)]));
    """
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            (folder / "qwen-image.ts").as_uri(),
            (folder / "minimax-h3-image.ts").as_uri(),
            json.dumps([sizes, prompt]),
        ],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    assert json.loads(result.stdout) == [
        [
            [nearest_qwen_image_size(size), nearest_minimax_h3_image_size(size)]
            for size in sizes
        ],
        transparent_prompt(prompt),
    ]
