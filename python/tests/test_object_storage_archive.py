"""Project archive round trips, verification and compatible TypeScript artifacts."""

import base64
import gzip
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.archive_artifact import (
    DEFAULT_MAX_UNCOMPRESSED_BYTES,
    ArchiveArtifactError,
    pack_archive,
    unpack_archive,
)
from molecule_api.bonds.archive_local_databases import SQLiteExternalState
from molecule_api.bonds.filesystem_uploads import FilesystemUploads
from molecule_api.bonds.object_storage_archive import (
    ObjectStorageArchiveConfig,
    ObjectStorageProjectArchive,
)
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.project import from_environment
from molecule_api.project_archive import ProjectArchives
from molecule_api.uploads import Uploads


def sample_parts():
    return [
        {
            "path": "source/é.txt",
            "mode": 0o4755,
            "content": b"source fixture",
            "kind": "source",
            "meta": {"label": "é"},
        },
        {
            "path": "database/sample.dump",
            "content": bytes(range(256)),
            "kind": "database",
            "meta": {"engine": "fixture", "format": "binary"},
        },
        {"path": "manifest.json", "content": b"caller-owned file"},
    ]


async def test_object_archive_lifecycle_and_verified_status(tmp_path):
    bonds = BondRegistry()
    scope = ProjectArchives(bonds)
    archive = ObjectStorageProjectArchive(bonds=bonds)
    scope.set_provider(archive)
    assert scope.get_provider() is archive and scope.has_provider()
    storage = FilesystemUploads(tmp_path / "objects")
    Uploads(bonds).set_provider(storage)
    source = {
        "projectId": "fixture",
        "parts": sample_parts(),
        "metadata": {"release": "v1"},
        "minParts": 3,
        "requiredPaths": ["source/é.txt"],
    }
    result = await scope.require_provider().archive(source)
    assert result["verified"] and all(result["verification"].values())
    other = await archive.archive(source)
    assert result["storageId"] != other["storageId"]
    assert other["orphanCleanup"] == {"attempted": False, "deleted": False}

    status = await archive.status(result["storageId"])
    assert status["manifest"] == result["manifest"]
    restored = await archive.restore(
        {"projectId": "destination", "storageId": result["storageId"]}
    )
    assert (
        restored["projectId"] == "destination"
        and restored["manifest"]["projectId"] == "fixture"
    )
    paths = {part["path"]: part for part in restored["parts"]}
    assert paths["source/é.txt"]["mode"] == 0o755
    assert paths["database/sample.dump"]["content"] == bytes(range(256))
    assert paths["manifest.json"]["content"] == b"caller-owned file"

    stored = storage.directory / result["storageId"]
    uncompressed = gzip.decompress(stored.read_bytes())
    assert b'"projectId": "fixture"' in uncompressed
    stored.write_bytes(
        gzip.compress(
            uncompressed.replace(
                b'"projectId": "fixture"', b'"projectId": "changed"', 1
            )
        )
    )
    with pytest.raises(ArchiveArtifactError, match="digest does not match"):
        await archive.status(result["storageId"])
    with pytest.raises(ArchiveArtifactError, match="digest does not match"):
        await archive.restore(
            {"projectId": "destination", "storageId": result["storageId"]}
        )
    await archive.remove(result["storageId"])
    assert await archive.status(result["storageId"]) is None
    assert await archive.status(other["storageId"]) is not None


async def test_generated_application_archive_wiring(tmp_path, monkeypatch):
    monkeypatch.delenv("MOLECULE_ARCHIVE_SQLITE_DATABASES", raising=False)
    storage = FilesystemUploads(tmp_path / "objects")
    app = from_environment(
        SQLitePool(str(tmp_path / "application.sqlite")),
        [],
        providers={
            "uploads": storage,
            "project-archive": ObjectStorageProjectArchive(),
        },
        named_providers={
            "project-archive-external-state": {
                "sqlite": SQLiteExternalState.from_environment()
            }
        },
    )
    scope = ProjectArchives(app.state.bonds)
    provider = scope.get_external_state_provider("sqlite")
    assert provider is not None
    with pytest.raises(ValueError, match="MOLECULE_ARCHIVE_SQLITE_DATABASES"):
        await provider.capture({"projectId": "generated", "workDir": tmp_path})
    monkeypatch.setenv("MOLECULE_ARCHIVE_SQLITE_DATABASES", '{"generated":[]}')
    assert (await provider.capture({"projectId": "generated", "workDir": tmp_path}))[
        "records"
    ] == []
    result = await scope.require_provider().archive(
        {"projectId": "generated", "parts": sample_parts()}
    )
    assert result["verified"] and (storage.directory / result["storageId"]).is_file()


async def test_object_archive_size_paths_and_corrupt_readback_cleanup(tmp_path):
    class CorruptReadback(FilesystemUploads):
        async def get_file(self, id):
            async def changed():
                yield b"fixture read-back corruption"

            return changed()

    uploads = CorruptReadback(tmp_path / "objects")
    archive = ObjectStorageProjectArchive(ObjectStorageArchiveConfig(uploads))
    source = {"projectId": "test", "parts": sample_parts()}
    failure = await archive.archive(source)
    assert not failure["verified"]
    assert (
        failure["verification"]["downloaded"]
        and not failure["verification"]["checksumMatched"]
    )
    assert failure["orphanCleanup"] == {"attempted": True, "deleted": True}
    assert not (uploads.directory / failure["storageId"]).exists()
    skipped = ObjectStorageProjectArchive(
        ObjectStorageArchiveConfig(uploads, verify_on_archive=False)
    )
    retained = await skipped.archive(source)
    assert (
        not retained["verified"]
        and (uploads.directory / retained["storageId"]).exists()
    )
    assert retained["orphanCleanup"] == {"attempted": False, "deleted": False}

    with pytest.raises(ArchiveArtifactError, match="minimum number"):
        await archive.archive({"projectId": "test", "parts": []})
    with pytest.raises(ArchiveArtifactError, match="Required paths"):
        await archive.archive({**source, "requiredPaths": ["package.json"]})
    with pytest.raises(ArchiveArtifactError, match="colliding"):
        await archive.archive(
            {
                **source,
                "parts": [
                    {"path": "a/é.txt", "content": b"one"},
                    {"path": "A/e\u0301.txt", "content": b"two"},
                ],
            }
        )
    with pytest.raises(ArchiveArtifactError, match="canonical"):
        await archive.archive(
            {**source, "parts": [{"path": "source//draft.txt", "content": b"draft"}]}
        )
    small = ObjectStorageProjectArchive(
        ObjectStorageArchiveConfig(uploads, max_uncompressed_bytes=1000)
    )
    with pytest.raises(ArchiveArtifactError, match="uncompressed byte limit"):
        await small.archive(source)
    with pytest.raises(ArchiveArtifactError, match="uncompressed byte limit"):
        unpack_archive(gzip.compress(b"y" * 2000), 1000)


def test_typescript_and_python_format_three_archive_interoperability():
    root, node = os.getenv("MOLECULE_TEST_ARCHIVE_JS_DIR"), shutil.which("node")
    if not root or not node:
        pytest.skip("Published TypeScript archive comparison is opt-in")
    reference = Path(
        root, "node_modules/@molecule/api-project-archive-object-storage/dist"
    ).resolve()
    max_bytes = DEFAULT_MAX_UNCOMPRESSED_BYTES
    manifest, artifact = pack_archive(
        "fixture",
        sample_parts(),
        "2026-12-07T10:00:00.000Z",
        {"scope": "reference"},
        max_bytes,
    )
    script = """
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
const built = new URL(process.argv[1])
const { validateArtifact } = await import(new URL('artifact.js', built))
const { createProjectArchiveProvider } = await import(new URL('provider.js', built))
const python = Buffer.from(readFileSync(0, 'utf8'), 'base64')
const validated = validateArtifact(python, 'python-fixture', 512 * 1024 * 1024, 2 * 1024 * 1024 * 1024)
let stored
const uploads = {
  upload(_field, contents) {
    return { id: 'typescript-fixture', uploadPromise: (async () => {
      const chunks = []
      for await (const chunk of contents) chunks.push(chunk)
      stored = Buffer.concat(chunks)
    })() }
  },
  async getFile(id) { return id === 'typescript-fixture' ? Readable.from([stored]) : null },
  async deleteFile() {},
}
const proof = await createProjectArchiveProvider({ uploads }).archive({ projectId: 'reference', parts: validated.parts })
process.stdout.write(JSON.stringify({ verified: proof.verified, digest: validated.manifest.parts.sha256, artifact: stored.toString('base64') }))
"""
    result = subprocess.run(
        [node, "--input-type=module", "--eval", script, reference.as_uri() + "/"],
        input=base64.b64encode(artifact).decode(),
        text=True,
        capture_output=True,
        check=True,
        timeout=20,
    )
    typescript = json.loads(result.stdout)
    assert (
        typescript["verified"] and typescript["digest"] == manifest["parts"]["sha256"]
    )
    restored, parts = unpack_archive(
        base64.b64decode(typescript["artifact"]), max_bytes
    )
    assert restored["projectId"] == "reference"
    assert {part["path"]: part["content"] for part in parts} == {
        part["path"]: part["content"] for part in sample_parts()
    }


async def test_project_archive_in_live_s3_storage():
    endpoint = os.getenv("MOLECULE_TEST_S3_ENDPOINT")
    if not endpoint:
        pytest.skip("Live S3 fixture is unavailable")
    pytest.importorskip("boto3")
    from molecule_api.bonds.s3_uploads import S3Uploads, S3UploadsConfig

    store = S3Uploads(
        S3UploadsConfig(
            bucket=os.environ["MOLECULE_TEST_S3_BUCKET"],
            endpoint=endpoint,
            region="garage",
            force_path_style=True,
            credentials={
                "accessKeyId": os.environ["MOLECULE_TEST_S3_ACCESS_KEY"],
                "secretAccessKey": os.environ["MOLECULE_TEST_S3_SECRET_KEY"],
            },
            checksum_algorithm="none",
        )
    )
    archive = ObjectStorageProjectArchive(ObjectStorageArchiveConfig(store))
    stored = None
    try:
        result = await archive.archive(
            {"projectId": "garage-archive-fixture", "parts": sample_parts()}
        )
        stored = result["storageId"]
        assert result["verified"]
        assert (await archive.status(stored))["manifest"] == result["manifest"]
        assert (
            await archive.restore(
                {"projectId": "restored-fixture", "storageId": stored}
            )
        )["manifest"] == result["manifest"]
    finally:
        if stored:
            await archive.remove(stored)
        await store.close()
