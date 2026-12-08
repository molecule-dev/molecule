"""Text and image classifier contracts with local receivers and provider isolation."""

import json
import os
import shutil
import subprocess
import threading
from base64 import b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.content_classifiers import (
    MODERATION_SERVICE_LIMITS,
    MoleculeContentClassifier,
    OpenAIContentClassifier,
    OpenAIModerationError,
    to_moderation_result,
)
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.content_moderation import ContentModeration, ImageContentClassifier

_SCORES = {"harassment": 0.81, "sexual": 0.21, "violence": 0.54}
_FLAGS = {"harassment": False, "sexual": False, "violence": True}


class ApplicationModeration:
    name = "application"

    async def check(self, content, options=None):
        return {"flagged": False, "categories": []}

    async def check_image(self, image, options=None):
        return {"flagged": False, "categories": []}

    async def report(self, data):
        return {**data, "id": "application-report", "status": "pending"}

    async def get_reports(self, options=None):
        return {"data": [], "total": 0, "limit": 10, "offset": 0}

    async def resolve_report(self, report_id, resolution):
        return None


def test_classifier_and_full_moderation_bonds_are_independent():
    facade = ContentModeration(BondRegistry())
    other = ContentModeration(BondRegistry())
    with pytest.raises(LookupError, match="classifier"):
        facade.require_classifier()
    with pytest.raises(LookupError, match="content-moderation"):
        facade.require_provider()
    classifier = OpenAIContentClassifier(api_key="")
    facade.set_classifier(classifier)
    assert facade.has_classifier() and isinstance(
        facade.require_classifier(), ImageContentClassifier
    )
    assert not facade.has_provider()
    application = ApplicationModeration()
    facade.set_provider(application)
    assert facade.get_provider() is application
    assert facade.get_classifier() is classifier
    assert not other.has_classifier() and not other.has_provider()


def test_openai_option_normalization_matches_original_typescript():
    node = shutil.which("node")
    original = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/moderation/openai/src/classifier.ts"
    )
    if not node or not original.is_file():
        pytest.skip("Node and the original OpenAI classifier are required")
    source = """
        import { readFileSync } from 'node:fs'
        const {toModerationResult} = await import(process.argv[1])
        const input = JSON.parse(readFileSync(0, 'utf8'))
        console.log(JSON.stringify(input.options.map(o => toModerationResult(input.entry, o))))
    """
    options = [
        {},
        {"categories": ["sexual"]},
        {"threshold": 0.6},
        {"categories": ["other"], "threshold": 0},
    ]
    javascript = subprocess.run(
        [node, "--input-type=module", "-e", source, original.as_uri()],
        input=json.dumps(
            {
                "entry": {
                    "category_scores": _SCORES,
                    "categories": _FLAGS,
                    "flagged": True,
                },
                "options": options,
            }
        ),
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert [
        to_moderation_result(_SCORES, _FLAGS, option) for option in options
    ] == json.loads(javascript.stdout)


@pytest.fixture
def receiver():
    requests = []

    class RequestHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers["Authorization"], body))
            marker = (
                body.get("input", [{}])[0].get("text")
                if self.path == "/v1/moderations"
                else body.get("content")
            )
            if marker == "unexpected redirect":
                self.send_response(307)
                self.send_header("Location", "/never-follow")
                self.end_headers()
                return
            status = 200
            if self.path == "/v1/moderations":
                if body["input"][0].get("text") == "provider refusal":
                    status, result = 429, {"error": "fixture-openai"}
                else:
                    result = {
                        "results": [
                            {
                                "category_scores": _SCORES,
                                "categories": _FLAGS,
                                "flagged": True,
                            }
                        ]
                    }
            elif body.get("content") == "limited":
                status, result = 429, {
                    "errorKey": "broker.error.rateLimited",
                    "error": "fixture-molecule",
                }
                self.send_response(status)
                self.send_header("Retry-After", "5")
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())
                return
            else:
                result = {
                    "flagged": False,
                    "categories": [],
                    "reasoning": "local receiver",
                }
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(result).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), RequestHandler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


async def test_text_image_and_error_contracts(receiver):
    origin, requests = receiver
    openai = OpenAIContentClassifier("fixture-openai", base_url=origin + "/v1")
    molecule = MoleculeContentClassifier(
        "fixture-molecule", services_url=origin + "/api/v1/services"
    )
    filtered = await openai.check("Neutral fixture", {"categories": ["harassment"]})
    assert filtered == {
        "flagged": False,
        "categories": [{"category": "harassment", "score": 0.81, "flagged": False}],
    }
    inline = b"fixture-image"
    encoded = b64encode(inline).decode()
    visual = await openai.check_image(
        inline, {"mimeType": "image/png", "threshold": 0.6}
    )
    assert visual["flagged"] and visual["categories"][0]["category"] == "harassment"
    hosted_text = await molecule.check(
        "Safe sample", {"categories": ["violence"], "context": "Local"}
    )
    assert hosted_text["flagged"] is False
    hosted_image = await molecule.check_image(inline, {"threshold": 0.5})
    assert hosted_image["reasoning"] == "local receiver"
    assert requests == [
        (
            "/v1/moderations",
            "Bearer fixture-openai",
            {
                "model": "omni-moderation-latest",
                "input": [{"type": "text", "text": "Neutral fixture"}],
            },
        ),
        (
            "/v1/moderations",
            "Bearer fixture-openai",
            {
                "model": "omni-moderation-latest",
                "input": [
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{encoded}"},
                    }
                ],
            },
        ),
        (
            "/api/v1/services/moderation/check",
            "Bearer fixture-molecule",
            {"content": "Safe sample", "categories": ["violence"]},
        ),
        (
            "/api/v1/services/moderation/check-image",
            "Bearer fixture-molecule",
            {"image": encoded, "mimeType": "image/jpeg", "threshold": 0.5},
        ),
    ]
    with pytest.raises(MoleculeServiceError) as oversized:
        await molecule.check_image(
            b"x" * (MODERATION_SERVICE_LIMITS["maxImageBytes"] + 1)
        )
    assert oversized.value.status == 413
    assert len(requests) == 4
    with pytest.raises(MoleculeServiceError) as rate:
        await molecule.check("limited")
    assert rate.value.status == 429 and rate.value.retry_after_seconds == 5
    with pytest.raises(OpenAIModerationError) as refused:
        await openai.check("provider refusal")
    assert refused.value.status == 429 and "fixture-openai" not in str(refused.value)
    assert rate.value.error_key == "broker.error.rateLimited"
    assert "fixture-molecule" not in str(rate.value)
    with pytest.raises(OpenAIModerationError) as openai_redirect:
        await openai.check("unexpected redirect")
    with pytest.raises(MoleculeServiceError) as hosted_redirect:
        await molecule.check("unexpected redirect")
    assert openai_redirect.value.status == hosted_redirect.value.status == 307
    assert all(path != "/never-follow" for path, _, _ in requests)

    native_requests = list(requests)
    requests.clear()
    node = shutil.which("node")
    if not node:
        return
    script = """
        import { readFileSync } from 'node:fs';
        import { OpenaiContentClassifier } from './packages/api/bonds/moderation/openai/src/classifier.ts';
        import { MoleculeContentClassifier, MODERATION_SERVICE_LIMITS } from './packages/api/bonds/moderation/molecule/src/classifier.ts';
        const { origin, inline } = JSON.parse(readFileSync(0, 'utf8'));
        const openai = new OpenaiContentClassifier({apiKey: 'fixture-openai', baseUrl: origin + '/v1'});
        const molecule = new MoleculeContentClassifier({apiKey: 'fixture-molecule', servicesUrl: origin + '/api/v1/services'});
        const image = Buffer.from(inline, 'base64');
        const results = [
          await openai.check('Neutral fixture', {categories: ['harassment']}),
          await openai.checkImage(image, {mimeType: 'image/png', threshold: 0.6}),
          await molecule.check('Safe sample', {categories: ['violence'], context: 'Local'}),
          await molecule.checkImage(image, {threshold: 0.5}),
        ];
        const failures = [];
        for (const call of [
          () => molecule.checkImage(Buffer.alloc(MODERATION_SERVICE_LIMITS.maxImageBytes + 1)),
          () => molecule.check('limited'),
          () => openai.check('provider refusal'),
          () => openai.check('unexpected redirect'),
          () => molecule.check('unexpected redirect'),
        ]) {
          try {
            await call();
          } catch (error) {
            if (/fixture-(molecule|openai)/.test(error.message)) {
              throw new Error('Provider authentication material was exposed');
            }
            failures.push([error.status, error.errorKey ?? null, error.retryAfterSeconds ?? null]);
          }
        }
        console.log(JSON.stringify({results, failures}));
    """
    original = subprocess.run(
        [node, "--input-type=module", "-e", script],
        cwd=Path(__file__).resolve().parents[2],
        input=json.dumps({"origin": origin, "inline": encoded}),
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    assert json.loads(original.stdout) == {
        "results": [filtered, visual, hosted_text, hosted_image],
        "failures": [
            [413, "hostedServices.error.inputTooLarge", None],
            [429, rate.value.error_key, rate.value.retry_after_seconds],
            [429, None, None],
            [307, None, None],
            [307, None, None],
        ],
    }
    assert requests == native_requests


@pytest.mark.parametrize(
    ("key", "factory"),
    (
        ("OPENAI_API_KEY", OpenAIContentClassifier),
        ("MOLECULE_API_KEY", MoleculeContentClassifier),
    ),
)
async def test_live_configured_classifier(key, factory):
    if not os.getenv(key):
        pytest.skip(f"{key} is not configured")
    result = await factory().check("The train arrives at noon.")
    assert isinstance(result["flagged"], bool) and result["categories"]
