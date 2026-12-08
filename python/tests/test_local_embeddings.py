"""Verify local inference, bounded worker calls and worker teardown."""

import asyncio
import base64
import json
import os
import shutil
import struct
import subprocess
import sys
import wave
from io import BytesIO
from math import hypot, pi, sin, sumprod
from pathlib import Path

import pytest
from molecule_api.bonds.embeddinggemma import EmbeddingGemma, truncate_embedding
from molecule_api.bonds.local_embeddings import DEFAULT_MODEL, LocalEmbeddings


async def test_local_embeddings_worker_timeout_restart_cancel_and_close(monkeypatch):
    original = asyncio.create_subprocess_exec
    workers = []
    script = """
import json, sys, time
json.loads(sys.stdin.readline())
for line in sys.stdin:
    texts = json.loads(line)
    if 'slow' in texts:
        time.sleep(10)
    print(json.dumps({'vectors': [[len(text), 1] for text in texts]}), flush=True)
    """

    async def spawn(*args, **kwargs):
        assert args[-1] == "molecule_api.bonds.embedding_worker"
        worker = await original(sys.executable, "-u", "-c", script, **kwargs)
        workers.append(worker)
        return worker

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    store = LocalEmbeddings(batch_size=1, request_timeout_ms=500)
    try:
        assert await store.embed_documents([]) == [] and workers == []
        assert await store.embed_documents(["fixture", "longer document"]) == [
            [7, 1],
            [15, 1],
        ]
        assert len(workers) == 1

        slow = asyncio.create_task(store.embed_query("slow"))
        await asyncio.sleep(0.025)
        queued = asyncio.create_task(store.embed_query("queued"))
        results = await asyncio.gather(slow, queued, return_exceptions=True)
        assert isinstance(results[0], TimeoutError)
        assert isinstance(results[1], (RuntimeError, TimeoutError))
        assert await store.embed_query("recover") == [7, 1]
        assert len(workers) == 2 and workers[0].returncode is not None

        cancelled = asyncio.create_task(store.embed_query("slow"))
        await asyncio.sleep(0.025)
        cancelled.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancelled
        assert await store.embed_query("after cancel") == [12, 1]
        assert len(workers) == 3 and workers[1].returncode is not None

        during_close = asyncio.create_task(store.embed_query("slow"))
        await asyncio.sleep(0.025)
        await store.close()
        with pytest.raises(RuntimeError, match="closed"):
            await during_close
        with pytest.raises(RuntimeError, match="closed"):
            await store.embed_query("after close")
        assert all(worker.returncode is not None for worker in workers)
    finally:
        await store.close()


async def test_missing_offline_model_fails_without_remote_fetch(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    store = LocalEmbeddings(local_model_path=tmp_path, request_timeout_ms=10_000)
    try:
        assert (await store.embed({"input": []}))["embeddings"] == []
        with pytest.raises(
            RuntimeError, match="local-embeddings extra|could not load"
        ) as raised:
            await store.embed_query("fixture")
        assert str(tmp_path) not in str(raised.value)
    finally:
        await store.close()


async def test_bge_small_cpu_inference_works_offline(monkeypatch):
    model_path = os.getenv("MOLECULE_TEST_BGE_MODEL_PATH")
    if not model_path:
        pytest.skip(
            "MOLECULE_TEST_BGE_MODEL_PATH must point to the public BGE ONNX weights"
        )
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    cls = LocalEmbeddings(
        model=DEFAULT_MODEL, local_model_path=model_path, batch_size=2
    )
    mean = LocalEmbeddings(
        model=DEFAULT_MODEL,
        local_model_path=model_path,
        pooling="mean",
        normalize=False,
    )
    snippets = [
        "How do I reset my password?",
        "Password reset settings",
        "A short story about dinosaurs.",
    ]
    try:
        result = await cls.embed(
            {"input": snippets, "model": "ignored", "dimensions": 12}
        )
        assert result["model"] == DEFAULT_MODEL
        assert result["usage"] == {"promptTokens": 0, "totalTokens": 0}
        vectors = result["embeddings"]
        assert [len(vector) for vector in vectors] == [384] * 3
        assert [hypot(*vector) for vector in vectors] == pytest.approx([1, 1, 1])
        assert [
            sumprod(vectors[0], candidate) for candidate in vectors[1:]
        ] == pytest.approx([0.89033, 0.37277], abs=0.0001)
        assert await cls.embed_query(snippets[0]) == pytest.approx(
            vectors[0], abs=0.0001
        )
        mean_vector = await mean.embed_query(snippets[0])
        assert len(mean_vector) == 384 and hypot(*mean_vector) > 1.1
        assert mean_vector != vectors[0]
    finally:
        await asyncio.gather(cls.close(), mean.close())


async def test_bge_small_matches_original_cpu_worker(monkeypatch, tmp_path):
    model_path = os.getenv("MOLECULE_TEST_BGE_MODEL_PATH")
    fixture = os.getenv("MOLECULE_TEST_EMBEDDINGS_JS_DIR")
    node = shutil.which("node")
    if not model_path or not fixture or not node:
        pytest.skip("The pinned BGE weights and Transformers.js fixture are required")
    model_path = str(Path(model_path).resolve())
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-embeddings/local/src"
    )
    (tmp_path / "node_modules").symlink_to(Path(fixture).resolve() / "node_modules")
    (tmp_path / "package.json").write_text('{"type":"module"}')
    snippets = [
        "How do I reset my password?",
        "Settings for resetting a password.",
        "A field guide to dinosaurs.",
        "",
        "A multilingual snippet: café 森林",
        "Length limit behavior. " * 220,
    ]
    script = """
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {join} from 'node:path';
const [source, localModelPath] = process.argv.slice(1);
// Emit the checked-out provider with .js siblings so the real worker can resolve them.
for (const name of readdirSync(source).filter(name => name.endsWith('.ts'))) {
  const code = readFileSync(join(source, name), 'utf8');
  writeFileSync(name.replace(/\\.ts$/, '.js'), stripTypeScriptTypes(code));
}
const {createProvider} = await import('./provider.js');
const input = JSON.parse(readFileSync(0, 'utf8'));
const config = {localModelPath, allowRemoteModels:false, batchSize:2, inferenceThreads:1};
const cls = createProvider(config);
const mean = createProvider({...config, pooling:'mean', normalize:false});
const unpooled = createProvider({...config, pooling:'none'});
try {
  const batch = await cls.embed({input, model:'ignored', dimensions:12});
  const query = await cls.embedQuery(input[0]);
  const documents = await mean.embedDocuments(input.slice(0, 3));
  const empty = await cls.embed({input:[]});
  let rejectsTokenVectors = false;
  try { await unpooled.embedQuery(input[0]); }
  catch (error) { rejectsTokenVectors = String(error).includes('numeric vectors'); }
  process.stdout.write(JSON.stringify({batch, query, documents, empty, rejectsTokenVectors}));
} finally {
  await Promise.all([cls.close(), mean.close(), unpooled.close()]);
}
"""
    child = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "--eval",
        script,
        str(source),
        model_path,
        cwd=tmp_path,
        env={"PATH": os.environ.get("PATH", os.defpath)},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        output, _ = await asyncio.wait_for(
            child.communicate(json.dumps(snippets).encode()), 35
        )
    except TimeoutError:
        if child.returncode is None:
            child.kill()
            await child.wait()
        pytest.fail("The original BGE worker timed out", pytrace=False)
    assert child.returncode == 0 and output, "The original BGE worker failed"
    expected = json.loads(output)

    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    config = {
        "local_model_path": model_path,
        "allow_remote_models": False,
        "batch_size": 2,
    }
    cls = LocalEmbeddings(**config)
    mean = LocalEmbeddings(**config, pooling="mean", normalize=False)
    unpooled = LocalEmbeddings(**config, pooling="none")
    try:
        batch = await cls.embed(
            {"input": snippets, "model": "ignored", "dimensions": 12}
        )
        assert batch["model"] == expected["batch"]["model"] == DEFAULT_MODEL
        assert batch["usage"] == expected["batch"]["usage"]
        assert len(batch["embeddings"]) == len(snippets)
        for actual, original in zip(
            batch["embeddings"], expected["batch"]["embeddings"], strict=True
        ):
            assert len(actual) == 384
            assert actual == pytest.approx(original, abs=1e-5)
        assert await cls.embed_query(snippets[0]) == pytest.approx(
            expected["query"], abs=1e-5
        )
        documents = await mean.embed_documents(snippets[:3])
        for actual, original in zip(documents, expected["documents"], strict=True):
            assert actual == pytest.approx(original, abs=1e-5)
        assert await cls.embed({"input": []}) == expected["empty"]
        assert expected["rejectsTokenVectors"]
        with pytest.raises(RuntimeError, match="produce dense vectors"):
            await unpooled.embed_query(snippets[0])
    finally:
        await asyncio.gather(cls.close(), mean.close(), unpooled.close())


async def test_embeddinggemma_dimensions_capabilities_and_truncation():
    with pytest.raises(ValueError, match="dimensions"):
        EmbeddingGemma(dimensions=200)
    with pytest.raises(ValueError, match="dtype"):
        EmbeddingGemma(dtype="automatic")
    store = EmbeddingGemma()
    try:
        assert store.modalities == ("text",)
        assert (await store.embed({"input": []}))["usage"] == {
            "promptTokens": 0,
            "totalTokens": 0,
        }
        with pytest.raises(ValueError, match="dimensions"):
            await store.embed({"input": "sample", "dimensions": 10})
        with pytest.raises(ValueError, match="image modality"):
            await store.embed_content({"inputs": [{"image": b"fixture"}]})
        assert truncate_embedding([3, 4, 12], 2) == [0.6, 0.8]
        assert truncate_embedding([0, 0, 1], 2) == [0, 0]
        vector = [3, 4]
        assert truncate_embedding(vector, 2) is vector
    finally:
        await store.close()


def _audio_fixture() -> bytes:
    target = BytesIO()
    with wave.open(target, "wb") as audio:
        audio.setnchannels(2)
        audio.setsampwidth(2)
        audio.setframerate(8000)
        audio.writeframes(
            b"".join(
                struct.pack(
                    "<hh",
                    int(4000 * sin(2 * pi * 440 * i / 8000)),
                    int(3000 * sin(2 * pi * 220 * i / 8000)),
                )
                for i in range(2500)
            )
        )
    return target.getvalue()


def test_embeddinggemma_wav_decoding_and_resampling_match_typescript(tmp_path):
    pytest.importorskip("numpy")
    pytest.importorskip("PIL")
    from molecule_api.bonds.embeddinggemma_media import decode_wav, resample_audio

    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-embeddings/embeddinggemma/src/media.ts"
    )
    node = shutil.which("node")
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript WAV utilities are required")
    audio_file = tmp_path / "sample.wav"
    audio_file.write_bytes(_audio_fixture())
    script = """
      const { readFileSync } = await import('node:fs');
      const { decodeWav, resample } = await import(process.argv[1]);
      const result = decodeWav(readFileSync(process.argv[2]));
      console.log(JSON.stringify({ rate: result.sampleRate, input: [...result.samples], output: [...resample(result, 16000)] }));
    """
    result = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri(), str(audio_file)],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    expected = json.loads(result.stdout)
    samples, rate = decode_wav(audio_file.read_bytes())
    assert rate == expected["rate"] and samples.tolist() == expected["input"]
    assert resample_audio(samples, rate, 16000).tolist() == expected["output"]


async def test_embeddinggemma_image_audio_and_interleaved_local_inference(
    tmp_path, monkeypatch
):
    model_path = os.getenv("MOLECULE_TEST_EMBEDDINGGEMMA_MODEL_PATH")
    if (
        not model_path
        or not (Path(model_path) / "onnx/vision_encoder_quantized.onnx").is_file()
        or not (Path(model_path) / "onnx/audio_encoder_quantized.onnx").is_file()
    ):
        pytest.skip(
            "Live EmbeddingGemma test requires the image and audio ONNX encoders"
        )
    image_module = pytest.importorskip("PIL.Image")
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    image = tmp_path / "image.png"
    image_module.new("RGB", (96, 48), (15, 175, 50)).save(image)
    audio = {"data": _audio_fixture(), "mimeType": "audio/wav"}
    store = EmbeddingGemma(
        local_model_path=model_path, dtype="q8", modalities=("audio", "image", "audio")
    )
    try:
        assert store.modalities == ("text", "audio", "image")
        photo, tone, mixed, automatic = (
            await store.embed_content(
                {
                    "inputs": [
                        {"image": str(image)},
                        {"audio": audio},
                        {
                            "text": "Example <|image|> <|audio|>",
                            "image": image.read_bytes(),
                            "audio": audio,
                        },
                        {
                            "text": "Example",
                            "image": image.read_bytes(),
                            "audio": audio,
                        },
                    ],
                    "dimensions": 128,
                }
            )
        )["embeddings"]
        assert list(map(len, (photo, tone, mixed, automatic))) == [128] * 4
        assert [
            hypot(*row) for row in (photo, tone, mixed, automatic)
        ] == pytest.approx([1] * 4)
        assert automatic == pytest.approx(mixed, abs=1e-7)
        assert photo != tone and mixed not in (photo, tone)
        with pytest.raises(ValueError, match="WAV encoding"):
            await store.embed_content(
                {"inputs": [{"audio": {"data": b"fixture", "mimeType": "audio/ogg"}}]}
            )
        with pytest.raises(ValueError, match="sampled frames"):
            await store.embed_content({"inputs": [{"video": b"fixture"}]})
    finally:
        await store.close()


async def test_embeddinggemma_real_offline_text_and_task_prefixes(monkeypatch):
    model_path = os.getenv("MOLECULE_TEST_EMBEDDINGGEMMA_MODEL_PATH")
    if not model_path:
        pytest.skip(
            "MOLECULE_TEST_EMBEDDINGGEMMA_MODEL_PATH must point to the public ONNX weights"
        )
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    store = EmbeddingGemma(local_model_path=model_path, dtype="q8", batch_size=1)
    try:
        docs = await store.embed_documents(
            ["How do I reset my password?", "A short story about dinosaurs."]
        )
        assert list(map(len, docs)) == [768, 768]
        assert [hypot(*vector) for vector in docs] == pytest.approx([1, 1])
        text = "How do I reset my password?"
        query = await store.embed_query(text)
        assert query != docs[0]
        assert sumprod(query, docs[0]) > sumprod(query, docs[1])
        compact = await store.embed_content(
            {"inputs": [{"text": text}], "dimensions": 128}
        )
        assert compact["embeddings"][0] == pytest.approx(
            truncate_embedding(docs[0], 128)
        )
        assert compact["usage"] == {"promptTokens": 0, "totalTokens": 0}
    finally:
        await store.close()


async def test_embeddinggemma_multimodal_matches_original_cpu_model(
    run_original_provider,
    monkeypatch,
):
    model_path = os.getenv("MOLECULE_TEST_EMBEDDINGGEMMA_MODEL_PATH")
    fixture = os.getenv("MOLECULE_TEST_EMBEDDINGS_JS_DIR")
    if not model_path or not fixture:
        pytest.skip(
            "The pinned EmbeddingGemma weights and Transformers.js are required"
        )
    image_module = pytest.importorskip("PIL.Image")
    picture = BytesIO()
    image_module.new("RGB", (96, 48), (15, 175, 50)).save(picture, format="PNG")
    image = picture.getvalue()
    audio = _audio_fixture()
    text = "Coastal wildlife observation."
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    engine = EmbeddingGemma(
        local_model_path=model_path,
        allow_remote_models=False,
        dtype="q8",
        modalities=("image", "audio"),
        batch_size=2,
    )
    try:
        query = await engine.embed_query(text)
        documents = await engine.embed_documents([text, "Website password reset."])
        content = await engine.embed_content(
            {
                "inputs": [
                    {"image": image},
                    {"audio": audio},
                    {"text": text, "image": image, "audio": audio},
                ],
                "dimensions": 128,
            }
        )
    finally:
        await engine.close()

    original = await run_original_provider(
        "bonds/ai-embeddings/embeddinggemma",
        """
        const adapter = provider.createProvider({
          localModelPath:data.modelRoot, allowRemoteModels:false,
          device:'cpu', dtype:'q8', modalities:['image','audio'], batchSize:2
        });
        const image = Buffer.from(data.image,'base64');
        const audio = Buffer.from(data.audio,'base64');
        const query = await adapter.embedQuery(data.text);
        const documents = await adapter.embedDocuments([data.text,'Website password reset.']);
        const content = await adapter.embedContent({
          inputs:[{image},{audio},{text:data.text,image,audio}], dimensions:128,
        });
        process.stdout.write(JSON.stringify({query,documents,content}));
        """,
        {
            "modelRoot": str(Path(model_path).resolve().parents[1]),
            "text": text,
            "image": base64.b64encode(image).decode(),
            "audio": base64.b64encode(audio).decode(),
        },
        fixtures=(fixture,),
        timeout=120,
    )
    assert content["model"] == original["content"]["model"]
    assert content["usage"] == original["content"]["usage"]
    similarities = {}
    for label, measured, reference in zip(
        (
            "query",
            "related document",
            "unrelated document",
            "image",
            "audio",
            "interleaved",
        ),
        [query, *documents, *content["embeddings"]],
        [original["query"], *original["documents"], *original["content"]["embeddings"]],
        strict=True,
    ):
        assert len(measured) == len(reference)
        similarities[label] = sumprod(measured, reference) / (
            hypot(*measured) * hypot(*reference)
        )
    assert min(similarities.values()) >= 0.999, similarities
