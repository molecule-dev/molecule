"""Verify provider wire contracts, protected literals, retry, and usage."""

import asyncio
import json
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import sleep
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from molecule_api.ai_translation import AITranslation
from molecule_api.bond import BondRegistry
from molecule_api.bonds.amazon_translation import AmazonTranslation
from molecule_api.bonds.deepl_translation import DeepLTranslation
from molecule_api.bonds.google_translation import GoogleTranslation
from molecule_api.bonds.madlad_translation import (
    MadladTranslation,
    UnsupportedTranslationLanguage,
)
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.molecule_translation import MoleculeTranslation
from molecule_api.bonds.native_http import FetchHttp
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.translation_wire import TranslationRequestError, protect_text
from molecule_api.default_bonds import NoopAnalytics
from molecule_api.server import create_app


def test_translation_literal_protection_matches_typescript():
    node = shutil.which("node")
    upstream = Path(__file__).resolve().parents[2] / "packages/api/bonds/ai-translation"
    if node is None or not upstream.is_dir():
        pytest.skip(
            "Node and the original translation protection functions are required"
        )
    source = "Keep {{count}}, A&B, and A&B! ({{5}})."
    tokens = ["{{count}}", "A&B", "A&B!", "", "A&B"]
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import {readFileSync} from 'node:fs';
const {source, tokens} = JSON.parse(readFileSync(0, 'utf8'));
const result = {};
for (const vendor of ['deepl', 'google', 'amazon']) {
  const {maskText, unmaskText} = await import(`${process.argv[1]}/${vendor}/src/protect.ts`);
  const mask = maskText(source, tokens, false);
  result[vendor] = [mask.masked, unmaskText(mask.masked, mask.originals, vendor === 'amazon' ? mask.offset : false)];
}
console.log(JSON.stringify(result));
""",
            upstream.as_uri(),
        ],
        input=json.dumps({"source": source, "tokens": tokens}),
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    reference = json.loads(result.stdout)
    for vendor in ("deepl", "google", "amazon"):
        item = protect_text(source, tokens, vendor, markup=False)
        assert [item.masked, item.restore(item.masked)] == reference[vendor]
    collision = protect_text(
        "<x>0</x> {{name}} &amp;", ["{{name}}"], "deepl", markup=True
    )
    assert collision.restore("<x> 1 </x><x>0</x> &amp;") == " {{name}} <x>0</x> &amp;"


@pytest.fixture
def translation_receiver():
    key = uuid4().hex
    calls = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, payload, **headers):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            for field, value in headers.items():
                self.send_header(field, value)
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == "/languages":
                assert self.headers.get("Authorization") == f"Bearer {key}"
                result = {
                    "languages": ["et", "zh_Hant", "no", "ms_Arab", "apc", "en_US"]
                }
            elif url.path.removeprefix("/gateway").startswith("/v2/"):
                assert self.headers.get("Authorization") == f"DeepL-Auth-Key {key}"
                result = (
                    {"character_count": 16, "character_limit": 300_000}
                    if url.path.endswith("usage")
                    else [
                        {
                            "language": "ET",
                            "name": "Estonian",
                            "supports_formality": True,
                        }
                    ]
                )
            else:
                assert self.headers.get("X-Goog-Api-Key") == key
                result = {
                    "data": {"languages": [{"language": "et", "name": "Estonian"}]}
                }
            calls.append((url.path, parse_qs(url.query)))
            self.respond(200, result)

        def do_POST(self):
            path = self.path
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((path, payload))
            if path.removeprefix("/gateway") == "/v2/translate":
                assert self.headers.get("Authorization") == f"DeepL-Auth-Key {key}"
                if (
                    payload["text"] == ["retry"]
                    and sum(call == (path, payload) for call in calls) == 1
                ):
                    self.respond(429, {"message": key}, **{"Retry-After": "0"})
                    return
                if payload["text"] == ["declined"]:
                    self.respond(456, {"message": key})
                    return
                self.respond(
                    200,
                    {
                        "translations": [
                            {"text": "ET " + text, "detected_source_language": "EN"}
                            for text in payload["text"]
                        ]
                    },
                )
            elif path == "/language/translate/v2":
                assert self.headers.get("X-Goog-Api-Key") == key
                if (
                    payload["q"] == ["rate limited"]
                    and calls.count((path, payload)) == 1
                ):
                    self.respond(
                        403, {"error": {"message": f"User Rate Limit Exceeded: {key}"}}
                    )
                    return
                if payload["q"] == ["declined"]:
                    self.respond(
                        403, {"error": {"message": f"Permission denied: {key}"}}
                    )
                    return
                self.respond(
                    200,
                    {
                        "data": {
                            "translations": [
                                {"translatedText": "ET " + value}
                                for value in payload["q"]
                            ]
                        }
                    },
                )
            elif path == "/services/translation/translate":
                assert self.headers.get("Authorization") == f"Bearer {key}"
                if payload["text"] == "service over quota":
                    self.respond(
                        429,
                        {"error": key, "errorKey": "broker.error.rateLimited"},
                        **{"Retry-After": "2"},
                    )
                    return
                if payload["text"] == "service delayed":
                    sleep(0.5)
                    return
                batch = (
                    [payload["text"]]
                    if isinstance(payload["text"], str)
                    else payload["text"]
                )
                self.respond(
                    200,
                    {
                        "translations": [
                            {"text": "ET " + value, "detectedSourceLang": "en"}
                            for value in batch
                        ]
                    },
                )
            elif path == "/translate":
                assert self.headers.get("Authorization") == f"Bearer {key}"
                if (
                    payload["texts"] == ["sidecar busy"]
                    and calls.count((path, payload)) == 1
                ):
                    self.respond(503, {"error": key}, **{"Retry-After": "0"})
                    return
                if payload["texts"] == ["sidecar refused"]:
                    self.send_response(429)
                    self.end_headers()
                    self.wfile.write(b"Sidecar refused")
                    return
                if payload["texts"] == ["invalid sidecar response"]:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b"not JSON")
                    return
                values = []
                for value in payload["texts"]:
                    if value == "retry [0] now" or value in (
                        "repair [0] now",
                        "repair <x0/> now",
                        "repair ⟦0⟧ now",
                    ):
                        values.append("placeholder lost")
                    else:
                        values.append("T " + value)
                self.respond(200, {"translations": values})
            elif path == "/":
                auth = self.headers.get("Authorization", "")
                target = self.headers.get("X-Amz-Target", "")
                verified = (
                    auth.startswith(f"AWS4-HMAC-SHA256 Credential={key}/")
                    and "/eu-central-1/translate/aws4_request" in auth
                )
                calls.append((target.rsplit(".", 1)[-1], verified))
                if target.endswith(".ListLanguages"):
                    self.respond(
                        200,
                        {
                            "Languages": [
                                {"LanguageCode": "et", "LanguageName": "Estonian"}
                            ]
                        },
                    )
                elif payload["Text"] == "no metadata":
                    self.respond(200, {"TargetLanguageCode": "et"})
                elif payload["Text"] == "retry" and calls.count((path, payload)) == 1:
                    self.respond(500, {"__type": "InternalServerException"})
                elif payload["Text"] == "declined":
                    self.respond(
                        400, {"__type": "InvalidRequestException", "message": key}
                    )
                else:
                    self.respond(
                        200,
                        {
                            "TranslatedText": "ET " + payload["Text"],
                            "SourceLanguageCode": "en",
                            "TargetLanguageCode": "et",
                        },
                    )
            else:
                self.respond(404, {})

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        thread = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, calls
        finally:
            server.shutdown()
            thread.join(timeout=1)


async def test_deepl_translation_api_batching_and_usage(translation_receiver):
    origin, key, calls = translation_receiver
    translation = AITranslation(BondRegistry())
    assert translation.get_provider() is None
    with pytest.raises(LookupError):
        translation.require_provider()
    translation.set_provider(
        DeepLTranslation(base_url=origin, api_key=key, default_formality="prefer_more")
    )
    assert translation.require_provider().name == "deepl"
    output = await translation.translate(
        {
            "text": ["A&B {{name}} <text>"] * 51,
            "targetLang": "ET",
            "sourceLang": "EN",
            "protect": ["A&B", "{{name}}"],
            "glossaryId": "glossary-1",
            "context": "Formal notice",
            "modelType": "quality_optimized",
            "preserveFormatting": False,
        }
    )
    assert (
        output["translations"]
        == [{"text": "ET A&B {{name}} <text>", "detectedSourceLang": "EN"}] * 51
    )
    assert [len(payload["text"]) for _, payload in calls] == [50, 1]
    assert calls[0][1] == {
        "text": ["<x>0</x> <x>1</x> &lt;text&gt;"] * 50,
        "target_lang": "ET",
        "source_lang": "EN",
        "formality": "prefer_more",
        "glossary_id": "glossary-1",
        "context": "Formal notice",
        "model_type": "quality_optimized",
        "preserve_formatting": False,
        "tag_handling": "xml",
        "ignore_tags": ["x"],
    }
    assert await translation.get_usage() == {
        "characterCount": 16,
        "characterLimit": 300_000,
    }
    assert await translation.get_supported_languages("target") == [
        {"language": "ET", "name": "Estonian", "supportsFormality": True}
    ]
    assert calls[-1] == ("/v2/languages", {"type": ["target"]})
    await translation.translate({"text": "retry", "targetLang": "ET"})
    assert calls[-2] == calls[-1]
    with pytest.raises(TranslationRequestError) as declined:
        await translation.translate({"text": "declined", "targetLang": "ET"})
    assert declined.value.status == 456 and key not in str(declined.value)
    assert await translation.translate({"text": [], "targetLang": "ET"}) == {
        "translations": []
    }


async def test_deepl_matches_the_pinned_typescript_provider(translation_receiver):
    node, oracle = shutil.which("node"), os.getenv("MOLECULE_TEST_DEEPL_JS_DIR")
    if node is None or not oracle:
        pytest.skip("The pinned DeepL translation adapter is unavailable")
    origin, key, calls = translation_receiver
    package = Path(oracle) / "node_modules/@molecule/api-ai-translation-deepl"
    assert json.loads((package / "package.json").read_text())["version"] == "1.1.2"
    base_url = origin + "/gateway"
    options = {
        "text": [f"Fixture {index} with <b>{{{{name}}}}</b>" for index in range(52)],
        "targetLang": "ET",
        "sourceLang": "EN",
        "protect": ["{{name}}"],
        "tagHandling": "html",
        "modelType": "prefer_quality_optimized",
        "preserveFormatting": True,
        "context": "Support request",
    }
    script = """
import {readFileSync} from 'node:fs';
const {createProvider} = await import(process.argv[1]);
const {baseUrl, params} = JSON.parse(readFileSync(0, 'utf8'));
const translation = createProvider({
  apiKey: process.env.MOLECULE_TEST_DEEPL_FIXTURE_KEY,
  baseUrl,
  defaultFormality: 'prefer_more'
});
const translated = await translation.translate(params);
const languages = await translation.getSupportedLanguages('target');
const usage = await translation.getUsage();
process.stdout.write(JSON.stringify([translated, languages, usage]));
"""
    expected = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            script,
            (package / "dist/provider.js").as_uri(),
        ],
        input=json.dumps({"baseUrl": base_url, "params": options}),
        env={**os.environ, "MOLECULE_TEST_DEEPL_FIXTURE_KEY": key},
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    provider = DeepLTranslation(
        base_url=base_url, api_key=key, default_formality="prefer_more"
    )
    actual = [
        await provider.translate(options),
        await provider.get_supported_languages("target"),
        await provider.get_usage(),
    ]
    assert actual == json.loads(expected.stdout)
    assert calls[:4] == calls[4:]
    assert [path for path, _ in calls[:4]] == [
        "/gateway/v2/translate",
        "/gateway/v2/translate",
        "/v2/languages",
        "/gateway/v2/usage",
    ]


async def test_google_matches_the_pinned_typescript_provider(translation_receiver):
    node, oracle = (
        shutil.which("node"),
        os.getenv("MOLECULE_TEST_GOOGLE_TRANSLATION_JS_DIR"),
    )
    if node is None or not oracle:
        pytest.skip("The pinned Google translation adapter is unavailable")
    origin, key, calls = translation_receiver
    package = Path(oracle) / "node_modules/@molecule/api-ai-translation-google"
    assert json.loads((package / "package.json").read_text())["version"] == "1.0.3"
    base_url = origin + "/gateway"
    params = {
        "text": [f"Fixture {index} with {{name}}" for index in range(130)],
        "targetLang": "et",
        "sourceLang": "en",
        "protect": ["{name}"],
    }
    script = """
import {readFileSync} from 'node:fs';
const {createProvider} = await import(process.argv[1]);
const {baseUrl, params} = JSON.parse(readFileSync(0, 'utf8'));
const provider = createProvider({
  apiKey: process.env.MOLECULE_TEST_GOOGLE_FIXTURE_KEY,
  baseUrl
});
const translated = await provider.translate(params);
const languages = await provider.getSupportedLanguages('source');
const usage = await provider.getUsage();
process.stdout.write(JSON.stringify([translated, languages, usage]));
"""
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            script,
            (package / "dist/provider.js").as_uri(),
        ],
        input=json.dumps({"baseUrl": base_url, "params": params}),
        env={**os.environ, "MOLECULE_TEST_GOOGLE_FIXTURE_KEY": key},
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    expected, languages, usage = json.loads(result.stdout)
    provider = GoogleTranslation(base_url=base_url, api_key=key)
    assert await provider.translate(params) == expected
    assert await provider.get_supported_languages("source") == languages
    count = await provider.get_usage()
    assert count["characterCount"] == usage["characterCount"]
    assert count["characterLimit"] == float("inf") and usage["characterLimit"] is None
    assert calls[:3] == calls[3:]


async def test_google_retries_only_rate_limited_forbidden_requests(
    translation_receiver,
):
    origin, key, calls = translation_receiver
    provider = GoogleTranslation(base_url=origin, api_key=key)
    result = await provider.translate({"text": "rate limited", "targetLang": "et"})
    assert result["translations"][0]["text"] == "ET rate limited"
    assert len(calls) == 2 and calls[0] == calls[1]
    with pytest.raises(TranslationRequestError) as refused:
        await provider.translate({"text": "declined", "targetLang": "et"})
    assert refused.value.status == 403 and len(calls) == 3
    if key in str(refused.value):
        pytest.fail("The translation diagnostic repeated a private fixture key")


async def test_google_translation_api_batching_and_usage(translation_receiver):
    origin, key, calls = translation_receiver
    google = GoogleTranslation(base_url=origin, api_key=key)
    texts = ["A&B {{name}} <text>"] * 129 + ["x" * 25_000]
    output = await google.translate(
        {
            "text": texts,
            "targetLang": "et",
            "sourceLang": "en",
            "protect": ["{{name}}"],
            "context": "Unsent context",
        }
    )
    assert output["translations"] == [
        {"text": "ET " + text, "detectedSourceLang": "en"} for text in texts
    ]
    assert [len(payload["q"]) for _, payload in calls] == [128, 1, 1]
    assert calls[0][1] == {
        "q": ['A&amp;B <span translate="no">0</span> &lt;text&gt;'] * 128,
        "target": "et",
        "source": "en",
        "format": "html",
    }
    assert await google.get_supported_languages() == [
        {"language": "et", "name": "Estonian"}
    ]
    assert calls[-1] == ("/language/translate/v2/languages", {"target": ["en"]})
    assert await google.get_usage() == {
        "characterCount": sum(map(len, texts)),
        "characterLimit": float("inf"),
    }


async def test_molecule_translation_wire(translation_receiver):
    origin, key, calls = translation_receiver
    translation = MoleculeTranslation(api_key=key, services_url=origin + "/services")
    assert await translation.translate(
        {
            "text": "Hello {{name}}",
            "sourceLang": "en",
            "targetLang": "et",
            "protect": ["{{name}}"],
            "context": "Greeting",
            "formality": "less",
        }
    ) == {"translations": [{"text": "ET Hello {{name}}", "detectedSourceLang": "en"}]}
    assert calls == [
        (
            "/services/translation/translate",
            {
                "text": "Hello {{name}}",
                "sourceLang": "en",
                "targetLang": "et",
                "protect": ["{{name}}"],
                "context": "Greeting",
            },
        )
    ]
    assert {
        "language": "pt-BR",
        "name": "Brazilian Portuguese",
    } in await translation.get_supported_languages()
    assert await translation.get_usage() == {
        "characterCount": 14,
        "characterLimit": float("inf"),
    }
    with pytest.raises(MoleculeServiceError, match="MOLECULE_API_KEY") as missing:
        await MoleculeTranslation(api_key="", services_url=origin).translate(
            {"text": "Fixture", "targetLang": "et"}
        )
    assert missing.value.error_key == "aiTranslationMolecule.error.missingKey"


async def test_molecule_matches_the_pinned_typescript_provider(translation_receiver):
    node, oracle = (
        shutil.which("node"),
        os.getenv("MOLECULE_TEST_MOLECULE_TRANSLATION_JS_DIR"),
    )
    if node is None or not oracle:
        pytest.skip("The pinned Molecule translation adapter is unavailable")
    origin, key, calls = translation_receiver
    package = Path(oracle) / "node_modules/@molecule/api-ai-translation-molecule"
    services_url = f"{origin}/services/"
    fixtures = [
        {
            "text": ["Keep {{name}} 🙂", "Second"],
            "targetLang": "et",
            "sourceLang": "en",
            "context": "Account labels",
            "protect": ["{{name}}"],
            "formality": "less",
            "glossaryId": "unused",
            "modelType": "quality_optimized",
        },
        {"text": "Hello", "targetLang": "pt-BR", "protect": []},
    ]
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { servicesUrl, apiKey, fixtures } = JSON.parse(readFileSync(0, 'utf8'));
const { createProvider } = await import(`${process.argv[1]}/dist/index.js`);
const provider = createProvider({ servicesUrl, apiKey });
const results = [];
for (const params of fixtures) results.push(await provider.translate(params));
const languages = await provider.getSupportedLanguages('target');
const usage = await provider.getUsage();
try {
  await provider.translate({ text: 'service over quota', targetLang: 'et' });
  throw new Error('Expected refusal');
} catch (error) {
  if (error.status !== 429) throw error;
  console.log(JSON.stringify({ results, languages, count: usage.characterCount, limit: String(usage.characterLimit), refusal: [error.status, error.errorKey] }));
}
""",
            package.as_uri(),
        ],
        input=json.dumps(
            {"servicesUrl": services_url, "apiKey": key, "fixtures": fixtures}
        ),
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    expected = json.loads(result.stdout)
    expected_calls = calls.copy()
    calls.clear()
    provider = MoleculeTranslation(api_key=key, services_url=services_url)
    assert [await provider.translate(params) for params in fixtures] == expected[
        "results"
    ]
    assert await provider.get_supported_languages("target") == expected["languages"]
    assert await provider.get_supported_languages("source") == expected["languages"]
    assert len(expected["languages"]) == 80
    with pytest.raises(MoleculeServiceError) as refused:
        await provider.translate({"text": "service over quota", "targetLang": "et"})
    assert [refused.value.status, refused.value.error_key] == expected["refusal"]
    assert refused.value.retry_after_seconds == 2 and key not in str(refused.value)
    assert await provider.get_usage() == {
        "characterCount": expected["count"],
        "characterLimit": float(expected["limit"]),
    }
    assert calls == expected_calls


async def test_molecule_translation_times_out(translation_receiver):
    origin, key, _ = translation_receiver
    provider = MoleculeTranslation(
        api_key=key, services_url=f"{origin}/services", timeout_ms=100
    )
    with pytest.raises(MoleculeServiceError, match="timed out") as expired:
        await provider.translate({"text": "service delayed", "targetLang": "et"})
    assert expired.value.status == 504
    assert (await provider.get_usage())["characterCount"] == 0


async def test_amazon_matches_the_pinned_typescript_provider(translation_receiver):
    node, oracle = (
        shutil.which("node"),
        os.getenv("MOLECULE_TEST_AMAZON_TRANSLATION_JS_DIR"),
    )
    if node is None or not oracle:
        pytest.skip("The pinned Amazon Translate adapter is unavailable")
    origin, key, calls = translation_receiver
    package = Path(oracle) / "node_modules/@molecule/api-ai-translation-amazon"
    credentials = {"accessKeyId": key, "secretAccessKey": uuid4().hex}
    fixtures = [
        {
            "text": ["Hello {{name}} and {{42}} 🙂", "{{name}} & world"],
            "protect": ["{{name}}"],
            "glossaryId": "terms",
            "targetLang": "et",
            "formality": "more",
        },
        *(
            {
                "text": "explicit source",
                "targetLang": "et",
                "sourceLang": "en",
                "formality": preference,
            }
            for preference in ("less", "prefer_less", "prefer_more", "default")
        ),
        {"text": "no metadata", "targetLang": "et", "sourceLang": "fi"},
        {"text": "retry", "targetLang": "et"},
        {"text": "ä" * 5000, "targetLang": "et"},
        {"text": [], "targetLang": "et"},
    ]
    invalid = [{"text": text, "targetLang": "et"} for text in ("", "ä" * 5001)]
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { origin, credentials, fixtures, invalid } = JSON.parse(readFileSync(0, 'utf8'));
const { createProvider } = await import(`${process.argv[1]}/dist/index.js`);
const provider = createProvider({ endpoint: origin, region: 'eu-central-1', credentials });
const results = [];
for (const params of fixtures) results.push(await provider.translate(params));
for (const params of invalid) {
  try { await provider.translate(params); results.push(false); }
  catch (error) { results.push(/non-empty|10,000 bytes/.test(error.message)); }
}
const languages = await provider.getSupportedLanguages('source');
const usage = await provider.getUsage();
console.log(JSON.stringify({ results, languages, usage: { ...usage, characterLimit: String(usage.characterLimit) } }));
""",
            package.as_uri(),
        ],
        input=json.dumps(
            {
                "origin": origin,
                "credentials": credentials,
                "fixtures": fixtures,
                "invalid": invalid,
            }
        ),
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    expected = json.loads(result.stdout)
    expected_calls = calls.copy()
    calls.clear()
    amazon = AmazonTranslation(
        endpoint=origin, region="eu-central-1", credentials=credentials
    )
    try:
        actual = [await amazon.translate(params) for params in fixtures]
        for params in invalid:
            with pytest.raises(ValueError, match="non-empty|10,000 bytes"):
                await amazon.translate(params)
            actual.append(True)
        assert actual == expected["results"]
        assert await amazon.get_supported_languages("source") == expected["languages"]
        assert await amazon.get_usage() == {
            **expected["usage"],
            "characterLimit": float(expected["usage"]["characterLimit"]),
        }
        assert calls == expected_calls
        assert [verified for name, verified in calls if name != "/"] == [True] * 11
    finally:
        await amazon.close()


async def test_amazon_translation_signed_protocol(
    translation_receiver, monkeypatch, caplog
):
    origin, key, calls = translation_receiver
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", key)
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", uuid4().hex)
    monkeypatch.setenv("AWS_SESSION_TOKEN", uuid4().hex)
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setenv("AWS_TRANSLATE_REGION", "eu-central-1")
    amazon = AmazonTranslation(endpoint=origin)
    events = []

    class CaptureAnalytics(NoopAnalytics):
        async def track(self, event):
            events.append(event)

    registry = BondRegistry()
    registry.bond("database", SQLitePool(":memory:"))
    registry.bond("analytics", CaptureAnalytics())
    registry.bond("ai-translation", "amazon", amazon)
    create_app(registry, migrate=False)
    try:
        result = await amazon.translate(
            {
                "text": "Hello {{name}} and {{0}}",
                "targetLang": "et",
                "protect": ["{{name}}"],
                "formality": "prefer_more",
                "glossaryId": "glossary",
            }
        )
        assert result == {
            "translations": [
                {"text": "ET Hello {{name}} and {{0}}", "detectedSourceLang": "en"}
            ]
        }
        assert calls[:2] == [
            (
                "/",
                {
                    "Text": "Hello {{1}} and {{0}}",
                    "SourceLanguageCode": "auto",
                    "TargetLanguageCode": "et",
                    "Settings": {"Formality": "FORMAL"},
                    "TerminologyNames": ["glossary"],
                },
            ),
            ("TranslateText", True),
        ]
        assert await amazon.get_supported_languages() == [
            {"language": "et", "name": "Estonian"}
        ]
        assert calls[-1] == ("ListLanguages", True)
        assert await amazon.get_usage() == {
            "characterCount": 24,
            "characterLimit": float("inf"),
        }
        with (
            pytest.raises(TranslationRequestError) as declined,
            caplog.at_level("DEBUG"),
        ):
            await amazon.translate({"text": "declined", "targetLang": "et"})
        assert declined.value.status == 400
        assert key not in str(declined.value) and key not in caplog.text
        await asyncio.sleep(0)
        assert events == [
            {
                "name": "bond.failure",
                "properties": {
                    "bond": "ai-translation-amazon",
                    "operation": "translate",
                    "errorName": "TranslationRequestError",
                },
            }
        ]
        with pytest.raises(ValueError, match="10,000 bytes"):
            await amazon.translate({"text": "õ" * 5001, "targetLang": "et"})
    finally:
        await amazon.close()


async def test_madlad_language_cache_and_progressive_placeholder_recovery(
    translation_receiver,
):
    origin, key, calls = translation_receiver
    service = MadladTranslation(
        base_url=origin, api_key=key, batch_size=2, beam_size=2, max_length=128
    )
    assert await service.translate({"text": [], "targetLang": "et"}) == {
        "translations": []
    }
    assert not calls
    original = ["stable {{word}} now", "retry {{word}} now", "repair {{word}} now"]
    result = await service.translate(
        {
            "text": original,
            "targetLang": "zh-TW",
            "sourceLang": "en",
            "protect": ["{{word}}"],
        }
    )
    assert result["translations"] == [
        {"text": "T stable {{word}} now", "detectedSourceLang": "en"},
        {"text": "T retry {{word}} now", "detectedSourceLang": "en"},
        {"text": "T repair {{word}} T now", "detectedSourceLang": "en"},
    ]
    assert calls[0] == ("/languages", {})
    assert all(
        path == "/translate"
        and request["target"] == "zh_Hant"
        and request["beamSize"] == 2
        and request["maxLength"] == 128
        for path, request in calls[1:]
    )
    assert [request["texts"] for _, request in calls[1:]] == [
        ["stable [0] now", "retry [0] now"],
        ["repair [0] now"],
        ["retry <x0/> now", "repair <x0/> now"],
        ["repair ⟦0⟧ now"],
        ["repair", "now"],
    ]
    assert {
        "language": "et",
        "name": "Estonian",
    } in await service.get_supported_languages()
    with pytest.raises(UnsupportedTranslationLanguage) as unsupported:
        await service.translate({"text": "fixture", "targetLang": "xx"})
    assert unsupported.value.code == "UNSUPPORTED_LANGUAGE"
    assert sum(path == "/languages" for path, _ in calls) == 1
    assert await service.get_usage() == {
        "characterCount": sum(map(len, original)),
        "characterLimit": float("inf"),
    }


async def test_madlad_matches_the_pinned_typescript_provider(translation_receiver):
    node, oracle = (
        shutil.which("node"),
        os.getenv("MOLECULE_TEST_MADLAD_TRANSLATION_JS_DIR"),
    )
    if node is None or not oracle:
        pytest.skip("The pinned MADLAD translation adapter is unavailable")
    origin, key, calls = translation_receiver
    package = Path(oracle) / "node_modules/@molecule/api-ai-translation-madlad"
    fixtures = [
        {"text": [], "targetLang": "et"},
        {
            "text": [
                "stable {{word}} now",
                "retry {{word}} now",
                "repair {{word}} now",
            ],
            "targetLang": "zh-TW",
            "sourceLang": "en",
            "protect": ["{{word}}"],
            "formality": "less",
        },
        {"text": "sidecar busy", "targetLang": "nb"},
        {"text": "valid 🙂", "targetLang": "ms_Arab"},
        {"text": "unsupported target", "targetLang": "xx"},
        {"text": "sidecar refused", "targetLang": "et"},
        {"text": "invalid sidecar response", "targetLang": "et"},
    ]
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { baseUrl, apiKey, fixtures } = JSON.parse(readFileSync(0, 'utf8'));
const { createProvider } = await import(`${process.argv[1]}/dist/index.js`);
const provider = createProvider({ baseUrl, apiKey, batchSize: 2, beamSize: 2, maxLength: 128 });
const results = [];
for (const params of fixtures) {
  try { results.push(await provider.translate(params)); }
  catch (error) { results.push(error.status ?? error.code); }
}
const usage = await provider.getUsage();
console.log(JSON.stringify({ results, languages: await provider.getSupportedLanguages('target'), count: usage.characterCount }));
""",
            package.as_uri(),
        ],
        input=json.dumps({"baseUrl": origin, "apiKey": key, "fixtures": fixtures}),
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    expected = json.loads(result.stdout)
    expected_calls = calls.copy()
    for fetch in (None, FetchHttp().request):
        calls.clear()
        service = MadladTranslation(
            base_url=origin,
            api_key=key,
            batch_size=2,
            beam_size=2,
            max_length=128,
            fetch=fetch,
        )
        actual = [await service.translate(item) for item in fixtures[:-3]]
        with pytest.raises(UnsupportedTranslationLanguage) as unsupported:
            await service.translate(fixtures[-3])
        with pytest.raises(TranslationRequestError) as refused:
            await service.translate(fixtures[-2])
        with pytest.raises(TranslationRequestError) as invalid:
            await service.translate(fixtures[-1])
        assert refused.value.status == 429 and key not in str(refused.value)
        assert [
            *actual,
            unsupported.value.code,
            refused.value.status,
            invalid.value.status,
        ] == expected["results"]
        assert await service.get_supported_languages("target") == expected["languages"]
        assert await service.get_usage() == {
            "characterCount": expected["count"],
            "characterLimit": float("inf"),
        }
        assert calls == expected_calls


async def test_madlad_supports_unauthenticated_compose_service():
    async def fetch(url, options):
        assert url == "http://madlad:8765/languages"
        assert options["method"] == "GET" and not options["headers"]
        return {"status": 200, "data": {"languages": ["et"]}}

    service = MadladTranslation(base_url="http://madlad:8765", api_key="", fetch=fetch)
    assert await service.get_supported_languages() == [
        {"language": "et", "name": "Estonian"}
    ]


async def test_live_madlad_sidecar():
    if not os.getenv("MADLAD_BASE_URL"):
        pytest.skip("MADLAD_BASE_URL is required for live sidecar verification")
    service = MadladTranslation()
    result = await service.translate(
        {"text": "Good morning {{name}}.", "targetLang": "de", "protect": ["{{name}}"]}
    )
    if (
        len(result["translations"]) != 1
        or "{{name}}" not in result["translations"][0]["text"]
    ):
        pytest.fail("The MADLAD sidecar did not preserve the requested placeholder")


@pytest.mark.parametrize(
    ("variable", "provider_type", "target"),
    [
        ("DEEPL_API_KEY", DeepLTranslation, "DE"),
        ("GOOGLE_TRANSLATE_API_KEY", GoogleTranslation, "de"),
        ("MOLECULE_API_KEY", MoleculeTranslation, "de"),
        ("AWS_ACCESS_KEY_ID", AmazonTranslation, "de"),
    ],
)
async def test_credentialed_translation(variable, provider_type, target):
    if not os.getenv(variable):
        pytest.skip(f"{variable} is required for live translation verification")
    provider = provider_type()
    try:
        result = await provider.translate(
            {
                "text": "Good morning {{name}}.",
                "targetLang": target,
                "protect": ["{{name}}"],
            }
        )
        if (
            len(result["translations"]) != 1
            or "{{name}}" not in result["translations"][0]["text"]
        ):
            pytest.fail(
                "The translation provider did not preserve the requested placeholder"
            )
    finally:
        if isinstance(provider, AmazonTranslation):
            await provider.close()
