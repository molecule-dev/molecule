"""Encrypted and mirrored uploads plus the S3 protocol through the genuine SDK."""

import asyncio
import hashlib
import json
import os
import shutil
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from secrets import token_hex
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from molecule_api.analytics import Analytics
from molecule_api.bond import BondRegistry
from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.bonds.encrypted_uploads import (
    EncryptedUploads,
    EncryptionContextMismatchError,
    EncryptionUnavailableError,
    InvalidEncryptionContextError,
    encode_encrypted_id,
    parse_encrypted_id,
)
from molecule_api.bonds.filesystem_uploads import FilesystemUploads
from molecule_api.bonds.mirror_uploads import (
    MIRROR_ID_PREFIX,
    MirrorTarget,
    MirrorUploads,
    decode_mirror_id,
    encode_mirror_id,
)
from molecule_api.encryption import Encryption, EncryptionStreamError
from molecule_api.uploads import FileInfo, UploadAbortedError, UploadRefusedError

_INFO = FileInfo("fixture.txt", "utf-8", "text/plain")


async def chunks(*values):
    for value in values:
        yield value


async def read(provider, identifier, **options):
    stream = await provider.get_file(identifier, **options)
    assert stream is not None
    return b"".join([chunk async for chunk in stream])


async def test_encrypted_upload_ciphertext_context_and_legacy_reads(tmp_path):
    storage = FilesystemUploads(tmp_path)
    encrypted = EncryptedUploads(
        storage, encryption=AesEncryption("64" * 32), chunk_bytes=4096
    )
    content = b"upload sample" * 400
    file = encrypted.upload("documentos-ñ", chunks(content[:200], content[200:]), _INFO)
    await file.wait()
    parsed = parse_encrypted_id(file.id)
    assert (
        parsed
        and parsed.context == "documentos-ñ"
        and file.id == encode_encrypted_id(parsed.context, parsed.inner_id)
    )
    ciphertext = (tmp_path / parsed.inner_id).read_bytes()
    assert file.uploaded and file.size == len(ciphertext) and content not in ciphertext
    assert await read(encrypted, file.id, expect_context="documentos-ñ") == content
    with pytest.raises(EncryptionContextMismatchError):
        await encrypted.get_file(file.id, expect_context="other-owner")
    corrupted = ciphertext[:-1] + bytes([ciphertext[-1] ^ 1])
    (tmp_path / parsed.inner_id).write_bytes(corrupted)
    with pytest.raises(EncryptionStreamError):
        await read(encrypted, file.id)
    await encrypted.delete_file(file.id)
    assert await encrypted.get_file(file.id) is None
    legacy = storage.upload("legacy", chunks(b"old data"), _INFO)
    await legacy.wait()
    assert (
        await read(encrypted, legacy.id, expect_context="ignored-for-legacy")
        == b"old data"
    )
    with pytest.raises(UploadRefusedError):
        encrypted.upload(
            "blocked",
            chunks(b"contents"),
            FileInfo("active.svg", "utf-8", "image/svg+xml"),
        )
    failures = []
    refusal = encrypted.upload(
        "blocked",
        chunks(b"contents"),
        FileInfo("active.svg", "utf-8", "image/svg+xml"),
        failures.append,
    )
    assert not refusal.uploaded
    with pytest.raises(UploadRefusedError):
        await refusal.wait()
    assert len(failures) == 1 and isinstance(failures[0], UploadRefusedError)


async def test_encrypted_upload_reports_unavailable_invalid_and_truncated_sources(tmp_path):
    bonds = BondRegistry()
    events = []

    class RecordingAnalytics:
        async def identify(self, user):
            pass

        async def page(self, page):
            pass

        async def track(self, event):
            events.append(event)

    Analytics(bonds).set_provider(RecordingAnalytics())
    storage = FilesystemUploads(tmp_path)
    provider = EncryptedUploads(storage, bonds=bonds)
    reported = []
    drained = asyncio.Event()

    async def finite_source():
        yield b"discarded body"
        drained.set()

    unavailable = provider.upload("doc", finite_source(), _INFO, reported.append)
    with pytest.raises(EncryptionUnavailableError):
        await unavailable.wait()
    await asyncio.wait_for(drained.wait(), 2)
    assert len(reported) == 1 and unavailable.id == ""

    Encryption(bonds).set_provider(AesEncryption(token_hex(32)))
    invalid = EncryptedUploads(storage, bonds=bonds, context=lambda _: "")
    rejected = invalid.upload("doc", chunks(b"never stored"), _INFO, reported.append)
    with pytest.raises(InvalidEncryptionContextError):
        await rejected.wait()

    class InterruptedUpload(Exception):
        pass

    async def interrupted_source():
        yield b"unpublished block" * 100_000
        raise InterruptedUpload("fixture")

    partial = provider.upload("doc", interrupted_source(), _INFO, reported.append)
    with pytest.raises(InterruptedUpload):
        await partial.wait()
    assert len(reported) == 3 and isinstance(reported[-1], InterruptedUpload)
    assert await provider.get_file(partial.id) is None
    assert list(tmp_path.iterdir()) == []

    future = asyncio.Event()

    async def waiting_source():
        yield b"first block" * 100_000
        await future.wait()

    active = provider.upload("doc", waiting_source(), _INFO, reported.append)
    await asyncio.sleep(0)
    await provider.abort_upload(replace(active))
    with pytest.raises(UploadAbortedError):
        await active.wait()
    assert await provider.get_file(active.id) is None
    assert len(reported) == 3
    await asyncio.sleep(0)
    assert [event["name"] for event in events] == ["bond.failure"] * 3
    assert [event["properties"] for event in events] == [
        {"bond": "uploads-encrypted", "operation": "upload", "errorName": error}
        for error in ("EncryptionUnavailableError", "InvalidEncryptionContextError")
    ] + [
        {"bond": "uploads-encrypted", "operation": "encrypt", "errorName": "InterruptedUpload"}
    ]


async def test_encrypted_uploads_interoperate_with_original_node_provider(tmp_path):
    node = shutil.which("node")
    bonds = Path(__file__).resolve().parents[2] / "packages/api/bonds"
    if node is None or not (bonds / "uploads/encrypted/src/provider.ts").is_file():
        pytest.skip("Node and the original encrypted upload provider are required")
    root = tmp_path / "shared"
    storage = FilesystemUploads(root)
    key = token_hex(32)
    context = "archive.ñ😀"
    provider = EncryptedUploads(storage, encryption=AesEncryption(key), chunk_bytes=4096)
    data = b"python payload" * 1024
    native = provider.upload(context, chunks(data), _INFO)
    legacy = storage.upload("doc", chunks(b"legacy payload"), _INFO)
    await native.wait()
    await legacy.wait()
    script = r"""
      import {registerHooks} from 'node:module';
      import {readFileSync} from 'node:fs';
      import {Readable} from 'node:stream';
      const stubs = {
        '@molecule/api-analytics': 'export function trackBondFailure() {}',
        '@molecule/api-bond': 'export const getLogger = () => ({warn() {}, error() {}, debug() {}});',
        '@molecule/api-encryption': 'export const getProvider = () => undefined; export const hasStreamEncryption = p => !!p?.encryptStream && !!p?.decryptStream;',
        '@molecule/api-i18n': 'export const t = (_, __, opts) => opts.defaultValue;',
        '@molecule/api-process-lifecycle': 'export function registerReadinessCheck() {}',
        '@molecule/api-uploads': 'export const blockedTypeRefusal = () => null; export class UploadAbortedError extends Error {}',
      };
      registerHooks({resolve(name, context, next) {
        if (name in stubs || name === './secrets.js') {
          return {url: 'data:text/javascript,' + encodeURIComponent(stubs[name] ?? 'export {}'), shortCircuit: true};
        }
        if (name.startsWith('./') && name.endsWith('.js')) {
          return next(name.slice(0, -3) + '.ts', context);
        }
        return next(name, context);
      }});
      const {createProvider, encodeEncryptedId, parseEncryptedId} = await import(process.argv[1]);
      const {createProvider: aes} = await import(process.argv[2]);
      const {provider: inner} = await import(process.argv[3]);
      const {key, context, native, legacy, identifiers} = JSON.parse(readFileSync(0, 'utf8'));
      const provider = createProvider({inner, encryption: aes({key}), chunkBytes: 4096});
      async function read(id, expectContext) {
        const stream = await provider.getFile(id, {expectContext});
        const content = [];
        for await (const chunk of stream) content.push(chunk);
        return Buffer.concat(content).toString();
      }
      const python = await read(native, context);
      const plaintext = await read(legacy, 'ignored');
      const mismatch = await provider.getFile(native, {expectContext: 'other'}).then(
        () => null, error => error.name);
      const file = provider.upload(context, Readable.from([Buffer.from('node payload'.repeat(1200))]),
        {filename: 'fixture.txt', encoding: 'utf-8', mimeType: 'text/plain'}, () => {});
      await file.uploadPromise;
      await provider.deleteFile(native);
      process.stdout.write(JSON.stringify({
        python, plaintext, mismatch, nodeId: file.id, size: file.size,
        parsed: identifiers.map(parseEncryptedId),
        surrogateId: encodeEncryptedId('prefix\ud800', 'file'),
      }));
    """
    identifiers = [
        "enc1.A.inner", "enc1._w.inner.with.dots", "enc1.w4.inner", native.id, legacy.id
    ]
    child = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        script,
        (bonds / "uploads/encrypted/src/provider.ts").as_uri(),
        (bonds / "encryption/aes/src/provider.ts").as_uri(),
        (bonds / "uploads/filesystem/src/provider.ts").as_uri(),
        env={"FILE_UPLOAD_PATH": str(root)},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    private_fixture = {
        "key": key,
        "context": context,
        "native": native.id,
        "legacy": legacy.id,
        "identifiers": identifiers,
    }
    result, _ = await asyncio.wait_for(
        child.communicate(json.dumps(private_fixture).encode()), 12
    )
    assert child.returncode == 0
    observed = json.loads(result)
    for value, decoded in zip(identifiers, observed["parsed"], strict=True):
        parsed = parse_encrypted_id(value)
        assert decoded == (
            {"context": parsed.context, "innerId": parsed.inner_id} if parsed else None
        )
    assert observed["surrogateId"] == encode_encrypted_id("prefix\ud800", "file")
    assert observed["python"] == data.decode() and observed["plaintext"] == "legacy payload"
    assert observed["mismatch"] == "EncryptionContextMismatchError"
    assert await provider.get_file(native.id) is None
    node_file = parse_encrypted_id(observed["nodeId"])
    assert node_file is not None and node_file.context == context
    assert len((root / node_file.inner_id).read_bytes()) == observed["size"]
    assert await read(provider, observed["nodeId"], expect_context=context) == b"node payload" * 1200
    await provider.delete_file(observed["nodeId"])
    assert await provider.get_file(observed["nodeId"]) is None


async def test_mirror_optional_target_and_fallback_and_required_cleanup(tmp_path):
    class FailingUploads(FilesystemUploads):
        def upload(self, *args):
            raise OSError("fixture target unavailable")

    primary, replica = (
        FilesystemUploads(tmp_path / "primary"),
        FilesystemUploads(tmp_path / "replica"),
    )
    unavailable = FailingUploads(tmp_path / "offline")
    events = []
    mirror = MirrorUploads(
        [
            MirrorTarget("a", primary),
            MirrorTarget("b", replica),
            MirrorTarget("optional", unavailable, False),
        ],
        on_target_failure=events.append,
    )
    data = b"fixture file" * 10
    record = mirror.upload("file", chunks(data[:5], data[5:]), _INFO)
    assert record.id.startswith(MIRROR_ID_PREFIX)
    await record.wait()
    copies = mirror.parse_id(record.id)
    assert (
        record.size == len(data)
        and record.uploaded
        and [copy["target"] for copy in copies] == ["a", "b"]
    )
    assert (
        encode_mirror_id(copies) == record.id and await read(mirror, record.id) == data
    )
    assert events[0].target == "optional" and events[0].operation == "upload"
    await primary.delete_file(copies[0]["id"])
    assert await read(mirror, record.id) == data
    assert (await mirror.locate(record.id))[0]["present"] == "unknown"
    with pytest.raises(FileNotFoundError):
        await mirror.delete_file(record.id)
    assert await mirror.get_file(record.id) is None
    assert mirror.parse_id(encode_mirror_id([copies[0], copies[0]])) is None
    mandatory = MirrorUploads(
        [MirrorTarget("a", primary), MirrorTarget("required", unavailable)]
    )
    failures = []
    file = mandatory.upload("file", chunks(data), _INFO, failures.append)
    with pytest.raises(OSError, match="fixture target unavailable") as failed:
        await file.wait()
    assert failures == [failed.value]
    assert not file.uploaded and not list((tmp_path / "primary").glob("[0-9a-f]*"))


async def test_mirrored_abort_stops_every_target_and_can_be_repeated(tmp_path):
    active = asyncio.Event()
    stalled = asyncio.Event()

    async def source():
        yield b"staged bytes"
        active.set()
        await stalled.wait()

    mirror = MirrorUploads(
        [
            MirrorTarget(name, FilesystemUploads(tmp_path / name))
            for name in ("one", "two")
        ]
    )
    failures = []
    record = mirror.upload("file", source(), _INFO, failures.append)
    await asyncio.wait_for(active.wait(), 3)
    assert mirror.is_mirror_id(record.id)
    await asyncio.gather(
        mirror.abort_upload(replace(record)), mirror.abort_upload(record)
    )
    with pytest.raises(UploadAbortedError):
        await asyncio.wait_for(record.wait(), 3)
    assert failures == []
    assert all(not list((tmp_path / name).glob("[0-9a-f]*")) for name in ("one", "two"))


async def test_mirror_ids_match_typescript_for_unicode_object_ids():
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/uploads/mirror/src/id.ts"
    )
    node = shutil.which("node")
    if node is None or not source.is_file():
        pytest.skip("Node and the original mirror ID codec are required")
    copies = [
        {"target": "primary", "id": "folder/雪"},
        {"target": "backup", "id": "escaped-\ud83d"},
    ]
    script = """
      import {readFileSync} from 'node:fs';
      const {encodeMirrorId, decodeMirrorId} = await import(process.argv[1]);
      const {copies, nativeId} = JSON.parse(readFileSync(0, 'utf8'));
      process.stdout.write(JSON.stringify({
        originalId: encodeMirrorId(copies), decodedNative: decodeMirrorId(nativeId),
      }));
    """
    native_id = encode_mirror_id(copies)
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        script,
        source.as_uri(),
        env={},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    data, _ = await asyncio.wait_for(
        process.communicate(
            json.dumps({"copies": copies, "nativeId": native_id}).encode()
        ),
        10,
    )
    assert process.returncode == 0
    known = json.loads(data)
    assert known["originalId"] == native_id
    assert known["decodedNative"] == decode_mirror_id(native_id) == copies


async def test_mirror_reports_the_first_error_when_every_optional_target_fails(
    tmp_path,
):
    class UnavailableUploads(FilesystemUploads):
        def __init__(self, directory, failure):
            super().__init__(directory)
            self.failure = failure

        def upload(self, *_args):
            raise self.failure

    first, second = (
        OSError("first unavailable fixture"),
        OSError("second unavailable fixture"),
    )
    mirror = MirrorUploads(
        [
            MirrorTarget("first", UnavailableUploads(tmp_path / "first", first), False),
            MirrorTarget(
                "second", UnavailableUploads(tmp_path / "second", second), False
            ),
        ]
    )
    errors = []
    file = mirror.upload("asset", chunks(b"fixture"), _INFO, errors.append)
    with pytest.raises(OSError) as failure:
        await file.wait()
    assert failure.value is first and errors == [first]
    assert not file.uploaded


@pytest.fixture
def s3_server():
    objects, uploads, observed = {}, {}, []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, content=b"", **headers):
            self.send_response(status)
            self.send_header("Content-Length", str(len(content)))
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(content)

        def address(self):
            url = urlsplit(self.path)
            endpoint = url.path.removeprefix("/fixture-bucket").lstrip("/")
            query = parse_qs(url.query, keep_blank_values=True)
            observed.append(
                (
                    self.command,
                    endpoint,
                    query,
                    self.headers.get("Authorization", "").startswith(
                        "AWS4-HMAC-SHA256"
                    ),
                    self.headers.get("x-amz-object-lock-mode"),
                    self.headers.get("x-amz-sdk-checksum-algorithm"),
                )
            )
            return endpoint, query

        def payload(self):
            if self.headers.get("Transfer-Encoding") != "chunked":
                return self.rfile.read(int(self.headers.get("Content-Length", "0")))
            content = bytearray()
            while count := int(self.rfile.readline().partition(b";")[0].strip(), 16):
                content.extend(self.rfile.read(count))
                self.rfile.read(2)
            while self.rfile.readline().strip():
                pass
            return bytes(content)

        def do_HEAD(self):
            key, _ = self.address()
            if not key:
                self.respond(200)
            elif key in objects:
                self.respond(200, objects[key], ETag='"file-etag"')
            else:
                self.respond(404)

        def do_GET(self):
            key, query = self.address()
            if "versioning" in query:
                self.respond(
                    200,
                    b"<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>",
                )
            elif "object-lock" in query:
                self.respond(
                    200,
                    b"<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>45</Days></DefaultRetention></Rule></ObjectLockConfiguration>",
                )
            elif key in objects:
                self.respond(200, objects[key])
            else:
                self.respond(404, b"<Error><Code>NoSuchKey</Code></Error>")

        def do_PUT(self):
            key, query = self.address()
            if "partNumber" in query:
                uploads[query["uploadId"][0]].append(self.payload())
                self.respond(200, ETag='"part-etag"')
            else:
                objects[key] = self.payload()
                self.respond(200, ETag='"file-etag"')

        def do_POST(self):
            key, query = self.address()
            if "uploads" in query:
                identifier = uuid4().hex
                uploads[identifier] = []
                self.respond(
                    200,
                    f"<InitiateMultipartUploadResult><UploadId>{identifier}</UploadId></InitiateMultipartUploadResult>".encode(),
                )
            else:
                self.payload()
                objects[key] = b"".join(uploads.pop(query["uploadId"][0]))
                self.respond(
                    200,
                    b"<CompleteMultipartUploadResult><Location>https://example.test/fixture</Location></CompleteMultipartUploadResult>",
                )

        def do_DELETE(self):
            key, query = self.address()
            if "uploadId" in query:
                uploads.pop(query["uploadId"][0], None)
            else:
                objects.pop(key, None)
            self.respond(204)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", objects, uploads, observed
        finally:
            server.shutdown()
            worker.join()


async def test_s3_sdk_put_multipart_read_head_delete_abort_object_lock(s3_server):
    pytest.importorskip("boto3")
    from molecule_api.bonds.s3_uploads import (
        ObjectLock,
        S3Uploads,
        S3UploadsConfig,
        bucket_protection_meets,
    )

    url, objects, uploads, observed = s3_server
    provider = S3Uploads(
        S3UploadsConfig(
            "fixture-bucket",
            endpoint=url,
            force_path_style=True,
            key_prefix="archives/",
            credentials={
                "accessKeyId": "fixture-id",
                "secretAccessKey": "fixture-access",
            },
            checksum_algorithm="none",
            max_attempts=1,
        )
    )
    try:
        await provider.ping()
        assert await provider.get_file(str(uuid4())) is None
        file = provider.upload("file", chunks(b"small-", b"object"), _INFO)
        await file.wait()
        assert file.size == 12 and objects[file.id] == b"small-object"
        assert await provider.head_file(file.id) == {"bytes": 12, "etag": '"file-etag"'}
        assert await read(provider, file.id) == b"small-object"
        await provider.delete_file(file.id)
        assert (
            await provider.get_file(file.id) is None
            and await provider.head_file(file.id) is None
        )
        protection = await provider.describe_bucket_protection()
        assert bucket_protection_meets(
            protection, {"mode": "GOVERNANCE", "minDays": 45}
        ) == {"ok": True, "reasons": []}
        assert not bucket_protection_meets(
            protection, {"mode": "COMPLIANCE", "minDays": 46}
        )["ok"]
        piece = b"x" * (5 * 1024 * 1024)
        file = provider.upload("file", chunks(piece, b"last-part"), _INFO)
        await file.wait()
        assert (
            file.uploaded
            and file.size == len(piece) + 9
            and file.location == "https://example.test/fixture"
        )
        assert objects[file.id] == piece + b"last-part" and not uploads
        active, stall = asyncio.Event(), asyncio.Event()

        async def unfinished():
            yield piece + b"!"
            active.set()
            await stall.wait()

        failures = []
        unfinished_file = provider.upload("file", unfinished(), _INFO, failures.append)
        await asyncio.wait_for(active.wait(), 5)
        assert uploads
        await provider.abort_upload(unfinished_file)
        with pytest.raises(UploadAbortedError):
            await unfinished_file.wait()
        assert not uploads and unfinished_file.id not in objects
        assert failures == []
        rejected = provider.upload(
            "file",
            chunks(b"unaccepted"),
            FileInfo("fixture.html", "7bit", "text/html"),
            failures.append,
        )
        assert not rejected.uploaded and rejected.completion is None
        assert (
            failures[-1].status == 415
            and failures[-1].key == "uploads.error.fileTypeBlocked"
        )

        broken = OSError("fixture upload failed")

        async def failed_source():
            yield b"partial"
            raise broken

        failed = provider.upload("file", failed_source(), _INFO, failures.append)
        with pytest.raises(OSError, match="fixture upload failed"):
            await failed.wait()
        assert failures[-1] is broken and failed.id not in objects
        assert all(request[3] for request in observed)
        locked = S3Uploads(
            S3UploadsConfig(
                "fixture-bucket",
                endpoint=url,
                force_path_style=True,
                credentials={
                    "accessKeyId": "fixture-id",
                    "secretAccessKey": "fixture-access",
                },
                object_lock=ObjectLock("GOVERNANCE", 10),
                max_attempts=1,
            )
        )
        try:
            protected = locked.upload("locked", chunks(b"protected fixture"), _INFO)
            await protected.wait()
            assert objects[protected.id] == b"protected fixture"
            assert observed[-1][4:] == ("GOVERNANCE", "CRC32")
        finally:
            await locked.close()
    finally:
        await provider.close()


async def test_s3_live_streams_to_a_local_compatible_service():
    if not (endpoint := os.getenv("MOLECULE_TEST_S3_ENDPOINT")):
        pytest.skip("A local S3-compatible service is opt-in")
    pytest.importorskip("boto3")
    from molecule_api.bonds.s3_uploads import S3Uploads, S3UploadsConfig

    config = S3UploadsConfig(
        os.environ["MOLECULE_TEST_S3_BUCKET"],
        region=os.getenv("MOLECULE_TEST_S3_REGION", "garage"),
        endpoint=endpoint,
        force_path_style=True,
        key_prefix=f"py-test/{uuid4().hex}/",
        checksum_algorithm="none",
        credentials={
            "accessKeyId": os.environ["MOLECULE_TEST_S3_ACCESS_KEY"],
            "secretAccessKey": os.environ["MOLECULE_TEST_S3_SECRET_KEY"],
        },
    )
    provider = S3Uploads(config)
    try:
        await provider.ping()
        prefix, suffix = b"1" * (5 * 1024 * 1024), b"end of fixture"
        uploaded = provider.upload("asset", chunks(prefix, suffix), _INFO)
        try:
            await uploaded.wait()
            assert uploaded.size == len(prefix) + len(suffix) and uploaded.uploaded
            assert (await provider.head_file(uploaded.id))["bytes"] == uploaded.size
            assert await read(provider, uploaded.id) == prefix + suffix
        finally:
            await provider.delete_file(uploaded.id)
        assert await provider.get_file(uploaded.id) is None
    finally:
        await provider.close()


async def test_s3_lifecycle_and_environment_bucket_switch_during_upload(monkeypatch):
    pytest.importorskip("boto3")
    from molecule_api.bonds.asgi_lifecycle import ASGILifecycle
    from molecule_api.bonds.s3_uploads import S3Uploads
    from molecule_api.bonds.sqlite import SQLitePool
    from molecule_api.process_lifecycle import ProcessLifecycle, ShutdownHook
    from molecule_api.project import from_environment

    class RecordingS3:
        def __init__(self):
            self.buckets = []
            self.closed = 0

        def head_bucket(self, *, Bucket):
            self.buckets.append(("head", Bucket))
            return {}

        def put_object(self, *, Bucket, **_options):
            self.buckets.append(("put", Bucket))
            return {}

        def close(self):
            self.closed += 1

    client = RecordingS3()
    provider = S3Uploads(client=client)
    database = SQLitePool(":memory:")
    app = from_environment(
        database,
        (),
        providers={"uploads": provider, "process-lifecycle": ASGILifecycle()},
    )
    lifecycle = ProcessLifecycle(app.state.bonds)
    shutdown_verified = []

    async def verify_closure():
        assert client.closed == 1
        await database.query("SELECT 1")
        shutdown_verified.append(True)

    lifecycle.register_shutdown_hook(
        ShutdownHook("verify-storage", verify_closure, order=40)
    )
    monkeypatch.setenv("AWS_S3_BUCKET", "first-bucket")
    started, finish = asyncio.Event(), asyncio.Event()

    async def stream():
        started.set()
        await finish.wait()
        yield b"fixture"

    async with app.router.lifespan_context(app):
        report = await lifecycle.is_ready()
        storage = next(
            check for check in report["checks"] if check["name"] == "storage"
        )
        assert storage["ok"] and not storage["critical"]
        uploaded = provider.upload("asset", stream(), _INFO)
        await started.wait()
        monkeypatch.setenv("AWS_S3_BUCKET", "next-bucket")
        finish.set()
        await uploaded.wait()
        await provider.ping()
        assert client.buckets == [
            ("head", "first-bucket"),
            ("put", "first-bucket"),
            ("head", "next-bucket"),
        ]
    assert shutdown_verified == [True] and client.closed == 1


async def test_s3_sdk_interoperates_with_original_provider_on_garage():
    endpoint = os.getenv("MOLECULE_TEST_S3_ENDPOINT")
    oracle = os.getenv("MOLECULE_TEST_S3_JS_DIR")
    node = shutil.which("node")
    if not endpoint or not oracle or node is None:
        pytest.skip(
            "Live S3-compatible storage and the pinned original SDK are required"
        )
    pytest.importorskip("boto3")
    from molecule_api.bonds.s3_uploads import S3Uploads, S3UploadsConfig

    root = Path(__file__).resolve().parents[2] / "packages/api/bonds/uploads/s3"
    dependencies = json.loads((root / "package.json").read_text())["dependencies"]
    for name in ("@aws-sdk/client-s3", "@aws-sdk/lib-storage"):
        metadata = Path(oracle) / "node_modules" / name / "package.json"
        assert json.loads(metadata.read_text())["version"] == dependencies[name]

    bucket = os.environ["MOLECULE_TEST_S3_BUCKET"]
    credentials = {
        "accessKeyId": os.environ["MOLECULE_TEST_S3_ACCESS_KEY"],
        "secretAccessKey": os.environ["MOLECULE_TEST_S3_SECRET_KEY"],
    }
    prefix = f"py-cross-language/{uuid4().hex}/"
    provider = S3Uploads(
        S3UploadsConfig(
            bucket,
            region=os.getenv("MOLECULE_TEST_S3_REGION", "garage"),
            endpoint=endpoint,
            force_path_style=True,
            key_prefix=prefix,
            credentials=credentials,
            checksum_algorithm="none",
        )
    )
    script = """
      import {registerHooks} from 'node:module';
      import {readFileSync} from 'node:fs';
      import {Readable} from 'node:stream';
      const oracle = process.argv[2];
      const stubs = {
        '@molecule/api-bond': 'export const getLogger = () => ({warn() {}, error() {}, debug() {}});',
        '@molecule/api-analytics': 'export function trackBondFailure() {}',
        '@molecule/api-proxy-agent': 'export const getProxyAgents = () => ({});',
        '@molecule/api-uploads': 'export const blockedTypeRefusal = () => null; export class UploadAbortedError extends Error {}',
        '@molecule/api-i18n': 'export const t = (_, __, opts) => opts.defaultValue;',
        '@molecule/api-process-lifecycle': 'export function registerReadinessCheck() {}; export function registerShutdownHook() {}',
        '@molecule/api-secrets': 'export function registerSecrets() {}',
      };
      registerHooks({
        resolve(name, context, next) {
          if (name in stubs) {
            return {url: 'data:text/javascript,' + encodeURIComponent(stubs[name]),
                    shortCircuit: true};
          }
          if (name.startsWith('@aws-sdk/')) {
            return next(name, {...context, parentURL: oracle});
          }
          if (name.startsWith('./') && name.endsWith('.js')) {
            return next(name.slice(0, -3) + '.ts', context);
          }
          return next(name, context);
        }
      });
      const {createProvider} = await import(process.argv[1]);
      const {config, pythonId} = JSON.parse(readFileSync(0, 'utf8'));
      const provider = createProvider(config);
      let uploaded;
      try {
        await provider.ping();
        const head = await provider.headFile(pythonId);
        const body = [];
        for await (const piece of await provider.getFile(pythonId)) body.push(piece);
        uploaded = provider.upload('asset', Readable.from([
          Buffer.alloc(5 * 1024 * 1024, 49), Buffer.from('node fixture'),
        ]), {filename: 'fixture.txt', encoding: 'utf-8', mimeType: 'text/plain'},
        () => {});
        await uploaded.uploadPromise;
        process.stdout.write(JSON.stringify({
          bytes: head.bytes, body: Buffer.concat(body).toString('utf8'),
          nodeId: uploaded.id, uploaded: uploaded.uploaded,
        }));
      } catch {
        if (uploaded) {
          try { await provider.deleteFile(uploaded.id); } catch {}
        }
        process.exitCode = 1;
      } finally {
        await provider.close();
      }
    """
    first = provider.upload("asset", chunks(b"python fixture"), _INFO)
    node_id = None
    try:
        await first.wait()
        process = await asyncio.create_subprocess_exec(
            node,
            "--input-type=module",
            "-e",
            script,
            (root / "src/provider.ts").as_uri(),
            (Path(oracle) / "package.json").as_uri(),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env={},
        )
        data, _ = await asyncio.wait_for(
            process.communicate(
                json.dumps(
                    {
                        "pythonId": first.id,
                        "config": {
                            "bucket": bucket,
                            "region": os.getenv("MOLECULE_TEST_S3_REGION", "garage"),
                            "endpoint": endpoint,
                            "forcePathStyle": True,
                            "credentials": credentials,
                            "keyPrefix": prefix,
                            "checksumAlgorithm": "none",
                        },
                    }
                ).encode()
            ),
            25,
        )
        assert process.returncode == 0
        observed = json.loads(data)
        node_id = observed.pop("nodeId")
        assert observed == {
            "bytes": first.size,
            "body": "python fixture",
            "uploaded": True,
        }
        expected = b"1" * (5 * 1024 * 1024) + b"node fixture"
        head = await provider.head_file(node_id)
        assert head is not None and head["bytes"] == len(expected)
        digest = hashlib.sha256()
        stream = await provider.get_file(node_id)
        assert stream is not None
        async for part in stream:
            digest.update(part)
        assert digest.digest() == hashlib.sha256(expected).digest()
    finally:
        if node_id is not None:
            await provider.delete_file(node_id)
        if first.uploaded:
            await provider.delete_file(first.id)
        await provider.close()
