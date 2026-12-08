"""Verify native filesystem uploads, route ownership, and safe download headers."""

import asyncio
import errno
import json
import os
import shutil
import subprocess
from base64 import b64encode
from pathlib import Path
from secrets import token_hex
from typing import Annotated

import pytest
from fastapi import Depends, Request, Response
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.bonds.asgi_body_parser import AsgiBodyParser
from molecule_api.bonds.asgi_lifecycle import ASGILifecycle
from molecule_api.bonds.encrypted_uploads import EncryptedUploads, parse_encrypted_id
from molecule_api.bonds.filesystem_uploads import FilesystemUploads
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.process_lifecycle import ProcessLifecycle
from molecule_api.server import create_app
from molecule_api.uploads import (
    FileInfo,
    ReceiveUploadsOptions,
    UploadAbortedError,
    UploadedFile,
    UploadParsers,
    UploadRefusedError,
    Uploads,
    base_upload_type,
    blocked_type_refusal,
    create_upload_parser,
    get_uploads,
    is_blocked_upload_type,
    is_inline_upload_type,
    receive_uploads,
    send_upload,
    set_parsed_uploads,
)


def test_independent_upload_factory_and_request_scoped_records(tmp_path):
    selected_storage = FilesystemUploads(tmp_path / "selected-storage")
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    parsers = UploadParsers(bonds)
    read_uploads = create_upload_parser(
        ReceiveUploadsOptions("first"), selected_storage
    )
    assert parsers.get_upload_parser_factory() is None

    def factory(options, storage):
        assert options.field == "first" and storage is selected_storage

        async def parse(request):
            first = UploadedFile("one", "first", "one.txt", "7bit", "text/plain")
            second = UploadedFile("two", "other", "two.txt", "7bit", "text/plain")
            set_parsed_uploads(request, "first", [first])
            set_parsed_uploads(request, "other", [second])
            assert get_uploads(request) == [first, second]
            set_parsed_uploads(request, "first", [])
            assert get_uploads(request) == [second] and not get_uploads(
                request, "first"
            )
            return [second]

        return parse

    parsers.set_upload_parser_factory(factory)
    assert parsers.get_upload_parser_factory() is factory
    app = create_app(bonds)

    @app.post("/uploads")
    async def endpoint(files: Annotated[list[UploadedFile], Depends(read_uploads)]):
        return [file.id for file in files]

    with TestClient(app) as client:
        assert client.post("/uploads").json() == ["two"]


async def test_filesystem_upload_lifecycle_and_abort(tmp_path):
    directory = tmp_path / "uploads"
    provider = FilesystemUploads(directory)
    accessor = Uploads(BondRegistry())
    assert not accessor.has_provider()
    with pytest.raises(LookupError, match="Upload provider not configured"):
        accessor.get_provider()
    accessor.set_provider(provider)
    assert accessor.get_provider() is provider and accessor.has_provider()
    await provider.ping()
    assert (directory / ".gitignore").read_text() == "*\n"

    async def pieces():
        yield b"molecule "
        yield b"upload"

    info = FileInfo("sample.txt", "7bit", "text/plain")
    file = accessor.get_provider().upload("document", pieces(), info)
    await file.wait()
    assert file.uploaded and file.size == 15
    assert file.metadata() == {
        "id": file.id,
        "fieldname": "document",
        "encoding": "7bit",
        "filename": "sample.txt",
        "mimetype": "text/plain",
        "size": 15,
        "uploaded": True,
    }
    stream = await provider.get_file(file.id)
    assert stream is not None
    assert b"".join([chunk async for chunk in stream]) == b"molecule upload"
    assert await provider.get_file("not-an-upload-id") is None
    await provider.delete_file(file.id)
    assert await provider.get_file(file.id) is None
    with pytest.raises(FileNotFoundError) as deleted:
        await provider.delete_file(file.id)
    assert deleted.value.errno == errno.ENOENT

    ready = asyncio.Event()
    finish = asyncio.Event()

    async def unfinished():
        yield b"first chunk"
        ready.set()
        await finish.wait()
        yield b"second chunk"

    failures = []
    canceled = provider.upload("document", unfinished(), info, failures.append)
    await ready.wait()
    await provider.abort_upload(canceled)
    with pytest.raises(UploadAbortedError):
        await canceled.wait()
    assert not canceled.uploaded
    assert {path.name for path in directory.iterdir()} == {".gitignore"}
    assert failures == []

    broken = OSError("fixture stream failed")

    async def failing_stream():
        yield b"first chunk"
        raise broken

    failed = provider.upload("document", failing_stream(), info, failures.append)
    with pytest.raises(OSError, match="fixture stream failed"):
        await failed.wait()
    assert failures == [broken]
    blocked = provider.upload(
        "document",
        pieces(),
        FileInfo("fixture.html", "7bit", "Text/HTML"),
        failures.append,
    )
    assert isinstance(failures[-1], UploadRefusedError)
    assert failures[-1].values == {"type": "text/html"}
    assert not blocked.uploaded and blocked.completion is None
    assert {path.name for path in directory.iterdir()} == {".gitignore"}


async def test_filesystem_uploads_interoperate_with_original_node_provider(tmp_path):
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/uploads/filesystem/src/provider.ts"
    )
    node = shutil.which("node")
    if node is None or not source.is_file():
        pytest.skip("Node and the original filesystem provider are required")
    directory = tmp_path / "shared-uploads"
    native = FilesystemUploads(directory)
    filename = "😀" * 512 + "tail"

    async def pieces():
        yield b"python fixture"

    file = native.upload("document", pieces(), FileInfo(filename, "7bit", "text/plain"))
    await file.wait()
    script = """
      import {registerHooks} from 'node:module';
      import {Readable} from 'node:stream';
      const stubs = {
        '@molecule/api-bond': 'export const getLogger = () => ({warn() {}, error() {}});',
        '@molecule/api-uploads': 'export const blockedTypeRefusal = () => null; export class UploadAbortedError extends Error {}',
        '@molecule/api-i18n': 'export const t = (_, __, opts) => opts.defaultValue;',
        '@molecule/api-process-lifecycle': 'export function registerReadinessCheck() {}',
      };
      registerHooks({
        resolve(name, context, next) {
          if (name in stubs) {
            return {url: 'data:text/javascript,' + encodeURIComponent(stubs[name]),
                    shortCircuit: true};
          }
          if (name.startsWith('./') && name.endsWith('.js')) {
            return next(name.slice(0, -3) + '.ts', context);
          }
          return next(name, context);
        }
      });
      const {provider, getFileStream} = await import(process.argv[1]);
      const pythonId = process.argv[2];
      const pieces = [];
      for await (const piece of getFileStream(pythonId)) pieces.push(piece);
      const uploaded = provider.upload('document', Readable.from([Buffer.from('node fixture')]),
        {filename: '😀'.repeat(512) + 'tail', encoding: '7bit', mimeType: 'text/plain'},
        () => { throw new Error('Unexpected upload failure'); });
      await uploaded.uploadPromise;
      await provider.deleteFile(pythonId);
      const missing = await provider.deleteFile(pythonId).then(() => false, error => error.code);
      process.stdout.write(JSON.stringify({
        pythonPayload: Buffer.concat(pieces).toString('utf8'),
        nodeId: uploaded.id, filename: uploaded.filename, missing,
      }));
    """
    child = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        script,
        source.as_uri(),
        file.id,
        env={"FILE_UPLOAD_PATH": str(directory)},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    data, _ = await asyncio.wait_for(child.communicate(), 12)
    assert child.returncode == 0
    observed = json.loads(data)
    node_id = observed.pop("nodeId")
    assert observed == {
        "pythonPayload": "python fixture",
        "filename": file.filename,
        "missing": "ENOENT",
    }
    assert await native.get_file(file.id) is None
    stream = await native.get_file_stream(node_id)
    assert b"".join([part async for part in stream]) == b"node fixture"
    with pytest.raises(ValueError, match="Invalid file ID"):
        await native.get_file_stream("not-an-upload-id")
    with pytest.raises(FileNotFoundError):
        await native.get_file_stream(file.id)


async def test_filesystem_upload_readiness_is_noncritical(tmp_path):
    directory = tmp_path / "uploads"
    provider = FilesystemUploads(directory)
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    Uploads(bonds).set_provider(provider)
    lifecycle = ProcessLifecycle(bonds)
    lifecycle.set_provider(ASGILifecycle())
    app = create_app(bonds)
    async with app.router.lifespan_context(app):
        await lifecycle.run_warmup()
        first = (await lifecycle.is_ready())["checks"]
        storage = next(check for check in first if check["name"] == "storage")
        assert storage["ok"] and not storage["critical"]
        (directory / ".gitignore").unlink()
        directory.rmdir()
        report = await lifecycle.is_ready()
        storage = next(
            check for check in report["checks"] if check["name"] == "storage"
        )
        assert report["ready"] and not storage["ok"] and not storage["critical"]
        assert not directory.exists()


def test_upload_media_and_download_headers_match_original_typescript():
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/core/uploads/src"
    if node is None or not source.is_dir():
        pytest.skip("Node and the original TypeScript upload contract are required")
    samples = [
        ["tést🙂.txt", " Text/Plain; charset=utf-8 ", True],
        ["unsafe.html", "text/HTML", True],
        ["fixture.mov", "VIDEO/QUICKTIME", True],
        ["fixture.mp3", "audio/mpeg", False],
        ["fixture.bin", "application/javascript", True],
        ["fixture.svg", "image/svg+xml", True],
        ["fixture.xml", "application/atom+xml", True],
        ["fixture.js", "application/ecmascript", True],
        ["fixture.js", "text/livescript", True],
        ["fixture.pdf", "application/pdf", True],
        ["x" * 199 + "🙂.png", "image/png", True],
        ["test\ud800.txt", "text/plain", True],
        ['fixture\r\n%".txt', "application/octet-stream", False],
    ]
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            import { registerHooks } from 'node:module';
            import { Readable, Writable } from 'node:stream';
            const samples = JSON.parse(readFileSync(0, 'utf8'));
            registerHooks({
              resolve(specifier, context, next) {
                if (specifier === '@molecule/api-i18n') {
                  return {
                    shortCircuit: true,
                    url: 'data:text/javascript,export const t = (_, values, options) => options.defaultValue',
                  };
                }
                if (specifier === './errors.js') return next('./errors.ts', context);
                return next(specifier, context);
              },
            });
            const { sendUpload, isInlineUploadType } = await import(process.argv[1] + '/send.ts');
            const { baseUploadType, isBlockedUploadType, blockedTypeRefusal } =
              await import(process.argv[1] + '/errors.ts');
            const output = [];
            for (const [filename, type, inline] of samples) {
              const headers = {};
              const target = new Writable({ write(buffer, encoding, done) { done(); } });
              target.setHeader = (name, value) => { headers[name.toLowerCase()] = String(value); };
              await sendUpload(target, Readable.from(['fixture']), { filename, type, inline, size: 7 });
              const refused = blockedTypeRefusal({ mimeType: type });
              output.push({
                base: baseUploadType(type), blocked: isBlockedUploadType(type),
                inline: isInlineUploadType(type), headers,
                refused: refused ? [refused.status, refused.errorKey, refused.message, refused.values] : null,
              });
            }
            console.log(JSON.stringify(output));
            """,
            source.as_uri(),
        ],
        input=json.dumps(samples),
        env={},
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr

    async def payload():
        yield b"fixture"

    output = []
    for name, mime, inline in samples:
        response = send_upload(
            payload(), filename=name, inline=inline, mime_type=mime, size=7
        )
        refusal = blocked_type_refusal(FileInfo(name, "7bit", mime))
        output.append(
            {
                "base": base_upload_type(mime),
                "blocked": is_blocked_upload_type(mime),
                "inline": is_inline_upload_type(mime),
                "headers": dict(response.headers),
                "refused": [refusal.status, refusal.key, str(refusal), refusal.values]
                if refusal
                else None,
            }
        )
    assert output == json.loads(result.stdout)


def test_multipart_uploads_are_owned_by_the_route_until_it_succeeds(tmp_path):
    storage_dir = tmp_path / "uploads"
    provider = FilesystemUploads(storage_dir)
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("uploads", provider)
    bonds.bond("body-parser", AsgiBodyParser())
    app = create_app(bonds)
    read_uploads = receive_uploads(
        ReceiveUploadsOptions(
            field="document", max_file_bytes=128, types=("text/*", "image/*")
        )
    )

    @app.post("/file", status_code=201)
    async def create_file(
        request: Request, files: Annotated[list[UploadedFile], Depends(read_uploads)]
    ):
        assert get_uploads(request, "document") == files
        if request.state.body.get("result") == "reject":
            return Response(status_code=400)
        return files[0].metadata()

    @app.get("/file/{stored_id}")
    async def read_file(stored_id: str):
        chunks = await provider.get_file(stored_id)
        if chunks is None:
            return Response(status_code=404)
        return send_upload(
            chunks, filename="tést.txt", mime_type="text/plain", inline=True, size=6
        )

    with TestClient(app) as client:
        upload = client.post(
            "/file", files={"document": ("tést.txt", b"stored", "text/plain")}
        )
        assert upload.status_code == 201
        file = upload.json()
        assert file["size"] == 6 and file["uploaded"] is True
        saved = client.get(f"/file/{file['id']}")
        assert saved.content == b"stored"
        assert saved.headers["content-disposition"].startswith("inline;")
        assert "t%C3%A9st.txt" in saved.headers["content-disposition"]
        assert saved.headers["content-security-policy"] == "sandbox; default-src 'none'"
        assert saved.headers["x-content-type-options"] == "nosniff"
        rejected = client.post(
            "/file",
            data={"result": "reject"},
            files={"document": ("another.txt", b"refused", "text/plain")},
        )
        assert rejected.status_code == 400
        blocked = client.post(
            "/file", files={"document": ("note.txt", b"plain example", "text/html")}
        )
        assert (
            blocked.status_code == 415
            and blocked.json()["errorKey"] == "uploads.error.fileTypeBlocked"
        )
        too_large = client.post(
            "/file", files={"document": ("large.txt", b"x" * 129, "text/plain")}
        )
        assert too_large.status_code == 413
        wrong_field = client.post(
            "/file", files={"different": ("note.txt", b"example", "text/plain")}
        )
        assert wrong_field.status_code == 400
        missing = client.post("/file", files={"title": (None, "No file here")})
        assert missing.status_code == 400
        assert {path.name for path in storage_dir.iterdir()} == {
            ".gitignore",
            file["id"],
        }


async def test_multipart_retention_matches_original_express(
    tmp_path, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_EXPRESS_SERVER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Express upload parser fixture is required")
    boundary = "contract"
    headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}

    def multipart(field="document", content=b"data", mime="text/plain", reject=False):
        text = b'--contract\r\nContent-Disposition: form-data; name="result"\r\n\r\n'
        text += (b"reject" if reject else b"keep") + b"\r\n"
        if field:
            text += (
                (
                    f'--contract\r\nContent-Disposition: form-data; name="{field}"; filename="fixture.txt"\r\n'
                    f"Content-Type: {mime}\r\n\r\n"
                ).encode()
                + content
                + b"\r\n"
            )
        return text + b"--contract--\r\n"

    cases = [
        multipart(),
        multipart(content=b"drop", reject=True),
        multipart(content=b"large"),
        multipart(field="wrong"),
        multipart(field=""),
        multipart(mime="image/png"),
        multipart()[: -len(b"--contract--\r\n")] + multipart(field="wrong"),
        multipart()[: -len(b"--contract--\r\n")] + multipart(),
    ]
    original = await run_original_provider(
        "bonds/middleware/body-parser-express",
        """
        const {default: express} = await import('express');
        const {once} = await import('node:events');
        const {getParsedUploads} = await import('@molecule/api-middleware-body-parser');
        const app = express();
        const stored = new Map();
        let sequence = 0;
        const storage = {
          upload(_name, stream, info) {
            const file = {id:String(++sequence), filename:info.filename};
            file.uploadPromise = (async () => {
              const chunks = [];
              for await (const chunk of stream) chunks.push(chunk);
              stored.set(file.id, Buffer.concat(chunks));
            })();
            return file;
          },
          async abortUpload() {},
          async deleteFile(id) { stored.delete(id); },
        };
        app.use(provider.provider);
        app.post('/file', provider.uploadParserFactory({field:'document', maxFileBytes:4,
          types:['text/*'], storage:()=>storage}), (req,res) => {
          const file = getParsedUploads(req,'document')[0];
          if (req.body.result === 'reject') { res.status(400).end(); return; }
          res.status(201).json({filename:file.filename, size:stored.get(file.id).length});
        });
        const server = app.listen(0,'127.0.0.1');
        if (!server.listening) await once(server,'listening');
        try {
          const results = [];
          for (const content of data.cases) {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/file`, {
              method:'POST', headers: data.headers, body: Buffer.from(content,'base64'),
            });
            const text = await response.text();
            results.push([response.status,text ? JSON.parse(text) : null]);
          }
          console.log(JSON.stringify({results, saved:[...stored.values()].map(value=>value.toString())}));
        } finally {
          await new Promise((ok,fail) => server.close(error => error ? fail(error) : ok()));
        }
        """,
        {"headers": headers, "cases": [b64encode(body).decode() for body in cases]},
        fixtures=(fixture,),
    )
    storage = FilesystemUploads(tmp_path)
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("body-parser", AsgiBodyParser())
    bonds.bond("uploads", storage)
    app = create_app(bonds)
    receive = receive_uploads(
        ReceiveUploadsOptions("document", max_file_bytes=4, types=("text/*",))
    )

    @app.post("/file", status_code=201)
    async def upload(
        request: Request, files: Annotated[list[UploadedFile], Depends(receive)]
    ):
        if request.state.body.get("result") == "reject":
            return Response(status_code=400)
        return {"filename": files[0].filename, "size": files[0].size}

    with TestClient(app) as client:
        for content, (status, payload) in zip(cases, original["results"], strict=True):
            result = client.post("/file", headers=headers, content=content)
            assert result.status_code == status
            if payload is None:
                assert not result.content
            else:
                assert result.json() == payload
    assert (
        [path.read_text() for path in tmp_path.iterdir() if path.name != ".gitignore"]
        == original["saved"]
        == ["data"]
    )


def test_encrypted_multipart_refuses_truncated_and_oversized_forms_before_writing(
    tmp_path,
):
    provider = EncryptedUploads(
        FilesystemUploads(tmp_path), encryption=AesEncryption(token_hex(32))
    )
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("uploads", provider)
    bonds.bond("body-parser", AsgiBodyParser())
    app = create_app(bonds)
    receive = receive_uploads(
        ReceiveUploadsOptions(field="document", max_files=2, max_file_bytes=16)
    )

    @app.post("/file", status_code=201)
    async def upload(files: Annotated[list[UploadedFile], Depends(receive)]):
        return [file.id for file in files]

    item = (
        b'--fixture\r\nContent-Disposition: form-data; name="document"; filename="test.txt"'
        b"\r\nContent-Type: text/plain\r\n\r\n"
    )
    headers = {"Content-Type": "multipart/form-data; boundary=fixture"}
    with TestClient(app) as client:
        truncated = client.post(
            "/file", headers=headers, content=item + b"complete\r\n" + item + b"cut"
        )
        assert truncated.status_code == 400
        oversized = client.post(
            "/file", files={"document": ("fixture.txt", b"x" * 17, "text/plain")}
        )
        assert oversized.status_code == 413
        assert list(tmp_path.iterdir()) == []
        complete = client.post(
            "/file", headers=headers, content=item + b"done\r\n--fixture--\r\n"
        )
        assert complete.status_code == 201
        parsed = parse_encrypted_id(complete.json()[0])
        assert parsed is not None
        assert (tmp_path / parsed.inner_id).read_bytes().startswith(b"MOLAEAD2")
