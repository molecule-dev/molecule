"""Verify native filesystem uploads, route ownership, and safe download headers."""

import asyncio
from typing import Annotated

import pytest
from fastapi import Depends, Request, Response
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_body_parser import AsgiBodyParser
from molecule_api.bonds.filesystem_uploads import FilesystemUploads
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.server import create_app
from molecule_api.uploads import (
    FileInfo,
    ReceiveUploadsOptions,
    UploadAbortedError,
    UploadedFile,
    UploadParsers,
    Uploads,
    create_upload_parser,
    get_uploads,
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

    ready = asyncio.Event()
    finish = asyncio.Event()

    async def unfinished():
        yield b"first chunk"
        ready.set()
        await finish.wait()
        yield b"second chunk"

    canceled = provider.upload("document", unfinished(), info)
    await ready.wait()
    await provider.abort_upload(canceled)
    with pytest.raises(UploadAbortedError):
        await canceled.wait()
    assert not canceled.uploaded
    assert {path.name for path in directory.iterdir()} == {".gitignore"}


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
