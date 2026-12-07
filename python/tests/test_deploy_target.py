"""S3 static release publication, cleanup, and live S3 compatibility."""

import json
import os
from hashlib import sha256
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.deploy_target import DeployTargets

pytest.importorskip("boto3")

from botocore.exceptions import ClientError

from molecule_api.bonds.s3_deploy_target import (
    DeployTargetError,
    S3DeployTarget,
    S3DeployTargetConfig,
    content_type_for,
    invalid_site_path,
)
from molecule_api.bonds.s3_uploads import S3UploadError


def request(site, release, **values):
    return {
        "siteId": site,
        "releaseId": release,
        "routing": {"basePath": " /docs/ ", "unmatchedPaths": "not-found"},
        "files": [
            {"path": "/index.html", "body": b"<h1>Molecule</h1>"},
            {"path": "/assets/site.js", "body": b"export const test = true"},
            {
                "path": "/a space/404.html",
                "body": b"Missing",
                "contentType": " text/html ",
            },
        ],
        **values,
    }


def storage_error(operation, code, status):
    return ClientError(
        {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}},
        operation,
    )


class MemoryS3:
    def __init__(self):
        self.objects = {}
        self.events = []
        self.put_error = None
        self.list_error = False

    def head_object(self, *, Bucket, Key):
        if Key not in self.objects:
            raise storage_error("HeadObject", "NotFound", 404)
        return {}

    def put_object(self, *, Bucket, Key, **params):
        if self.put_error and Key.endswith(self.put_error):
            raise storage_error("PutObject", "Unavailable", 503)
        if Key in self.objects and params["IfNoneMatch"] == "*":
            raise storage_error("PutObject", "PreconditionFailed", 412)
        self.events.append(("put", Key))
        self.objects[Key] = params
        return {}

    def list_objects_v2(self, *, Bucket, Prefix, ContinuationToken="0"):
        if self.list_error:
            raise storage_error("ListObjectsV2", "Unavailable", 503)
        keys = sorted(key for key in self.objects if key.startswith(Prefix))
        offset = int(ContinuationToken)
        return {
            "Contents": [{"Key": key} for key in keys[offset : offset + 2]],
            "IsTruncated": offset + 2 < len(keys),
            "NextContinuationToken": str(offset + 2),
        }

    def delete_objects(self, *, Bucket, Delete):
        for item in Delete["Objects"]:
            self.objects.pop(item["Key"], None)
        return {}


async def test_static_release_manifest_and_named_registry():
    store = MemoryS3()
    target = S3DeployTarget(
        S3DeployTargetConfig(
            "fixtures", "https://files.example.test/base/", key_prefix="/site files/"
        ),
        client=store,
    )
    registry = DeployTargets(BondRegistry())
    assert not registry.has_provider("static")
    with pytest.raises(LookupError, match="No deploy target is bonded"):
        registry.require_provider("static")
    registry.set_provider("static", target)
    assert registry.list_providers() == {"static": target}
    phases = []

    def observer(_message):
        raise RuntimeError("Observer disconnected")

    data = request("project", "first", onPhase=phases.append, log=observer)
    release = await registry.require_provider("static").deploy(data)
    assert phases == ["publishing"] and target.hosts == "static-files"
    assert release["routing"] == {"basePath": "/docs", "unmatchedPaths": "not-found"}
    assert release["fileCount"] == 3 and release["bytes"] == sum(
        len(file["body"]) for file in data["files"]
    )
    root = "site files/project/first/"
    assert release["origin"] == {
        "kind": "static-files",
        "filesBaseUrl": "https://files.example.test/base/site%20files/project/first/files/",
        "manifestUrl": "https://files.example.test/base/site%20files/project/first/manifest.json",
    }
    assert [event[1] for event in store.events][-1] == root + "manifest.json"
    manifest = json.loads(store.objects[root + "manifest.json"]["Body"])
    assert manifest["format"] == "molecule-static-site/1" and manifest[
        "publishedAt"
    ].endswith("Z")
    assert (
        manifest["files"]["/assets/site.js"]["etag"]
        == sha256(b"export const test = true").hexdigest()[:32]
    )
    assert manifest["files"]["/a space/404.html"]["contentType"] == "text/html"
    assert (
        store.objects[root + "files/index.html"]["CacheControl"]
        == "public, max-age=31536000, immutable"
    )
    with pytest.raises(DeployTargetError) as duplicate:
        await target.deploy(data)
    assert duplicate.value.code == "release-exists" and len(store.objects) == 4
    await target.deploy(request("project", "new"))
    await target.deploy(request("project-neighbor", "new"))
    await target.remove("project", {"keepReleaseIds": ["new"]})
    assert len(store.objects) == 8 and all(
        not key.startswith(root) for key in store.objects
    )
    await target.remove("project")
    await target.remove("project")
    assert all(key.startswith("site files/project-neighbor/") for key in store.objects)


async def test_static_release_validation_cancellation_and_upload_failure():
    store = MemoryS3()
    target = S3DeployTarget(
        S3DeployTargetConfig("fixtures", "https://files.example.test", concurrency=1),
        client=store,
    )
    await target.deploy(request("project", "keep"))
    before = dict(store.objects)
    with pytest.raises(DeployTargetError) as invalid:
        await target.deploy(
            request(
                "project", "invalid", files=[{"path": "relative.html", "body": b""}]
            )
        )
    assert invalid.value.code == "invalid-request"
    assert invalid_site_path("/double//slash") and invalid_site_path("/file/")
    assert content_type_for("/assets/fonts.woff2") == "font/woff2"
    assert content_type_for("/.hidden") == "application/octet-stream"

    def cancel_after_first_put():
        return any("/cancelled/" in key for key in store.objects)

    with pytest.raises(DeployTargetError) as cancelled:
        await target.deploy(
            request("project", "cancelled", isCancelled=cancel_after_first_put)
        )
    assert cancelled.value.code == "cancelled" and store.objects == before
    store.put_error = "/assets/site.js"
    with pytest.raises(S3UploadError):
        await target.deploy(request("project", "upload-fail"))
    assert store.objects == before
    store.list_error = True
    with pytest.raises(S3UploadError):
        await target.remove("project")
    assert store.objects == before


async def test_s3_deploy_target_live():
    endpoint = os.getenv("MOLECULE_TEST_S3_ENDPOINT")
    if not endpoint:
        pytest.skip("Live S3 fixture is unavailable")
    target = S3DeployTarget(
        S3DeployTargetConfig(
            bucket=os.environ["MOLECULE_TEST_S3_BUCKET"],
            endpoint=endpoint,
            region="garage",
            public_base_url="https://fixtures.example.test",
            force_path_style=True,
            credentials={
                "accessKeyId": os.environ["MOLECULE_TEST_S3_ACCESS_KEY"],
                "secretAccessKey": os.environ["MOLECULE_TEST_S3_SECRET_KEY"],
            },
        )
    )
    site = uuid4().hex
    try:
        await target.deploy(request(site, "first"))
        await target.deploy(request(site, "second"))
        with pytest.raises(DeployTargetError) as duplicate:
            await target.deploy(request(site, "second"))
        assert duplicate.value.code == "release-exists"
        keys = await target._list_keys(f"sites/{site}/")
        assert len(keys) == 8 and f"sites/{site}/second/manifest.json" in keys
        await target.remove(site, {"keepReleaseIds": ["second"]})
        assert len(await target._list_keys(f"sites/{site}/")) == 4
    finally:
        await target.remove(site)
        await target.close()
