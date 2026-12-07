"""Git host normalization and HTTP fixtures with an opt-in authenticated check."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.git_hosts import (
    GiteaProvider,
    GitHubProvider,
    GitLabProvider,
    SmolForgeProvider,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.git_provider import GitProviders

_TOKEN = "git-host-contract-fixture"
_HOST = "fixture.example.test"


@pytest.fixture
def git_service():
    seen = []
    github = {
        "full_name": "group/remote",
        "clone_url": "https://example.test/group/remote.git",
        "private": True,
        "size": 35,
        "default_branch": "trunk",
        "pushed_at": "2026-09-26T15:00:00Z",
    }
    gitea = dict(github, updated_at="2026-10-01T12:00:00Z")
    gitlab = {
        "path_with_namespace": "group/subgroup/remote",
        "http_url_to_repo": "https://example.test/group/subgroup/remote.git",
        "visibility": "internal",
        "statistics": {"repository_size": 2560},
        "last_activity_at": "2026-09-20T09:30:00Z",
    }
    smolforge = {
        "name": "remote",
        "visibility": "public",
        "owner": {"username": "group"},
        "created_at": "2026-08-22T16:00:00Z",
    }

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            path = url.path
            authorization = self.headers.get("Authorization")
            auth_expected = (
                f"{'token' if path.startswith('/api/v1/') else 'Bearer'} {_TOKEN}"
            )
            seen.append(
                (
                    path,
                    parse_qs(url.query),
                    authorization == auth_expected,
                    authorization is None,
                )
            )
            if path.endswith(("/missing", "%2Fmissing")):
                status, body = 404, {"message": "Missing"}
            elif path.endswith(("/unavailable", "%2Funavailable")):
                status, body = 503, {"message": "Private upstream text"}
            elif path == "/api/v3/user/repos":
                status, body = 200, [github, {"full_name": "incomplete"}]
            elif path == "/api/v4/projects":
                status, body = 200, [gitlab]
            elif path == "/api/v1/user/repos":
                status, body = 200, [gitea]
            elif path == "/api/repos":
                status, body = 200, {"repositories": [smolforge]}
            elif path.startswith("/api/v3/"):
                status, body = 200, github
            elif path.startswith("/api/v4/"):
                status, body = 200, gitlab
            elif path.startswith("/api/v1/"):
                status, body = 200, gitea
            elif path.endswith("/bare"):
                status, body = 200, smolforge
            else:
                status, body = 200, {"repository": smolforge}
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", seen
        finally:
            server.shutdown()
            worker.join()


@pytest.mark.parametrize(
    ("implementation", "listing", "query", "prefix", "size", "private", "updated"),
    [
        (
            GitHubProvider,
            "/api/v3/user/repos",
            {
                "per_page": "10",
                "sort": "pushed",
                "affiliation": "owner,collaborator,organization_member",
            },
            "/api/v3/repos/group/subgroup/space%20%23%3F",
            35,
            True,
            "2026-09-26T15:00:00Z",
        ),
        (
            GitLabProvider,
            "/api/v4/projects",
            {
                "per_page": "10",
                "membership": "true",
                "statistics": "true",
                "sort": "desc",
                "order_by": "last_activity_at",
            },
            "/api/v4/projects/group%2Fsubgroup%2Fspace%20%23%3F",
            3,
            True,
            "2026-09-20T09:30:00Z",
        ),
        (
            GiteaProvider,
            "/api/v1/user/repos",
            {"limit": "10"},
            "/api/v1/repos/group/subgroup/space%20%23%3F",
            35,
            True,
            "2026-10-01T12:00:00Z",
        ),
        (
            SmolForgeProvider,
            "/api/repos",
            {"per_page": "10"},
            "/api/repos/group/subgroup/space%20%23%3F",
            None,
            False,
            "2026-08-22T16:00:00Z",
        ),
    ],
)
async def test_git_provider_list_and_lookup_wires(
    git_service, implementation, listing, query, prefix, size, private, updated
):
    origin, seen = git_service
    provider = implementation(
        client_factory=lambda base: JsonHttpClient(origin + urlsplit(base).path)
    )
    [repository] = await provider.list_repositories(
        {"host": _HOST, "token": _TOKEN, "page": 2, "perPage": 10}
    )
    assert repository["fullName"].endswith("/remote")
    assert repository["private"] == private and repository["sizeKb"] == size
    assert repository["updatedAt"] == updated
    assert seen[0] == (
        listing,
        {key: [value] for key, value in {"page": "2", **query}.items()},
        True,
        False,
    )
    target = {"host": _HOST, "token": None, "path": "group/subgroup/space #?"}
    assert await provider.get_repository(target) == repository
    assert seen[1] == (
        prefix,
        {"statistics": ["true"]} if implementation is GitLabProvider else {},
        False,
        True,
    )
    assert await provider.get_repository(dict(target, path="group/missing")) is None
    with pytest.raises(VendorError) as unavailable:
        await provider.get_repository(dict(target, path="group/unavailable"))
    assert unavailable.value.status == 503 and "Private upstream text" not in str(
        unavailable.value
    )
    if implementation is SmolForgeProvider:
        assert (
            await provider.get_repository(dict(target, path="group/bare")) == repository
        )
        assert repository["url"] == f"https://{_HOST}/group/remote.git"


def test_named_git_registry_and_auth_metadata():
    registry = GitProviders(BondRegistry())
    github, gitlab, gitea, smolforge = (
        GitHubProvider(),
        GitLabProvider(),
        GiteaProvider(),
        SmolForgeProvider(),
    )
    with pytest.raises(LookupError, match="Register a Git provider first"):
        registry.require_git_provider("gitlab")
    for provider in (smolforge, github, gitlab, gitea):
        registry.register_git_provider(provider)
    assert [provider.id for provider in registry.list_git_providers()] == [
        "gitea",
        "github",
        "gitlab",
        "smolforge",
    ]
    assert registry.get_git_provider("gitlab") is gitlab
    assert registry.has_git_provider("gitea")
    replacement = GitHubProvider()
    registry.register_git_provider(replacement)
    assert registry.require_git_provider("github") is replacement
    assert github.api_base_for_host("github.com") == "https://api.github.com"
    assert github.api_base_for_host(f"{_HOST}:443") == f"https://{_HOST}:443/api/v3"
    assert (
        github.auth["kind"] == "oauth"
        and github.basic_auth_username == "x-access-token"
    )
    assert "read_api" in gitlab.auth["scope"] and gitlab.basic_auth_username == "oauth2"
    assert smolforge.basic_auth_username is None and smolforge.auth["kind"] == "pat"
    assert gitea.auth["scope"] == "write:repository"
    assert [
        provider.api_base_for_host(provider.default_host)
        for provider in (github, gitlab, gitea, smolforge)
    ] == [
        "https://api.github.com",
        "https://gitlab.com/api/v4",
        "https://gitea.com/api/v1",
        "https://forge.smol.ai/api",
    ]
    for provider in (github, gitea, gitlab, smolforge):
        with pytest.raises(ValueError, match="Invalid git provider host"):
            provider.api_base_for_host("https://fixture.example.test")
    registry.clear_git_providers()
    assert registry.list_git_providers() == []


async def test_live_github_lookups_in_public_molecule_repositories():
    if os.getenv("MOLECULE_TEST_LIVE_GITHUB") != "1":
        pytest.skip("Live GitHub lookup is opt-in")
    token = os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN")
    if not token:
        pytest.skip("GitHub credentials are unavailable")
    provider = GitHubProvider()
    for name in ("molecule-dev/molecule", "molecule-dev/mlcl"):
        repository = await provider.get_repository(
            {"host": provider.default_host, "token": token, "path": name}
        )
        assert (
            repository is not None
            and repository["fullName"] == name
            and repository["defaultBranch"]
        )
