"""GitHub, GitLab, Gitea, and SmolForge repository adapters."""

import re
from collections.abc import Callable, Mapping
from math import floor, isfinite
from typing import ClassVar
from urllib.parse import quote

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.git_provider import (
    GetRepositoryInput,
    GitProviderAuth,
    GitRepository,
    ListRepositoriesInput,
)

_HOST = re.compile(
    r"[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?\Z", re.ASCII
)
_COMPONENT_SAFE = "!~*'()"


def _string(raw: object) -> str | None:
    return raw if isinstance(raw, str) else None


def _number(raw: object) -> int | float | None:
    return (
        raw if type(raw) is int or (isinstance(raw, float) and isfinite(raw)) else None
    )


def _host(host: str) -> str:
    if not _HOST.fullmatch(host):
        raise ValueError(
            "Invalid git provider host. Expected a hostname and optional port."
        )
    return host.lower()


def _repo_path(path: str, *, nested: bool) -> str:
    parts = path.split("/")
    if any(not part or part in (".", "..") for part in parts):
        raise ValueError("Expected a repository path with non-empty name components.")
    if nested:
        return quote(path, safe=_COMPONENT_SAFE)
    return "/".join(quote(part, safe=_COMPONENT_SAFE) for part in parts)


class _GitHost:
    id: str
    label: str
    default_host: str
    basic_auth_username: str | None = "x-access-token"
    _auth: ClassVar[GitProviderAuth]
    _api_prefix: str
    _list_path = "user/repos"
    _repository_path = "repos"
    _auth_scheme = "Bearer"
    _accept: str | None = "application/json"
    _page_size_key = "per_page"
    _nested_path = False
    _list_filters: ClassVar[Mapping[str, str]] = {}
    _get_filters: ClassVar[Mapping[str, str]] = {}
    _updated_key = "updated_at"

    def __init__(
        self, *, client_factory: Callable[[str], JsonHttpClient] | None = None
    ) -> None:
        self._client_factory = client_factory or (
            lambda base: JsonHttpClient(base, timeout=15)
        )

    @property
    def auth(self) -> GitProviderAuth:
        return self._auth.copy()

    def api_base_for_host(self, host: str) -> str:
        return f"https://{_host(host)}/{self._api_prefix}"

    def api_headers(self, token: str | None) -> dict[str, str]:
        headers = {"user-agent": "molecule-dev"}
        if self._accept:
            headers["accept"] = self._accept
        if token:
            headers["authorization"] = f"{self._auth_scheme} {token}"
        return headers

    def _normalize(self, raw: Mapping[str, object], host: str) -> GitRepository | None:
        name, url = _string(raw.get("full_name")), _string(raw.get("clone_url"))
        if not name or not url:
            return None
        privacy = raw.get("private")
        return {
            "fullName": name,
            "url": url,
            "private": privacy if isinstance(privacy, bool) else None,
            "defaultBranch": _string(raw.get("default_branch")),
            "sizeKb": _number(raw.get("size")),
            "updatedAt": _string(raw.get(self._updated_key)),
            "description": _string(raw.get("description")),
        }

    def _list_body(self, response: object) -> object:
        return response

    def _get_body(self, response: object) -> object:
        return response

    async def list_repositories(
        self, request: ListRepositoriesInput
    ) -> list[GitRepository]:
        host = request["host"]
        transport = self._client_factory(self.api_base_for_host(host))
        result = await transport.get(
            self._list_path,
            {
                self._page_size_key: str(request["perPage"]),
                "page": str(request["page"]),
                **self._list_filters,
            },
            headers=self.api_headers(request["token"]),
        )
        records = self._list_body(result)
        if not isinstance(records, list):
            return []
        repositories = []
        for raw in records:
            if (
                isinstance(raw, Mapping)
                and (repo := self._normalize(raw, host)) is not None
            ):
                repositories.append(repo)
        return repositories

    async def get_repository(self, request: GetRepositoryInput) -> GitRepository | None:
        host = request["host"]
        transport = self._client_factory(self.api_base_for_host(host))
        path = _repo_path(request["path"], nested=self._nested_path)
        try:
            result = await transport.get(
                f"{self._repository_path}/{path}",
                self._get_filters,
                headers=self.api_headers(request["token"]),
            )
        except VendorError as error:
            if error.status == 404:
                return None
            raise
        raw = self._get_body(result)
        return self._normalize(raw, host) if isinstance(raw, Mapping) else None


class GitHubProvider(_GitHost):
    id, label, default_host = "github", "GitHub", "github.com"
    _auth: ClassVar[GitProviderAuth] = {
        "kind": "oauth",
        "authorizeUrl": "https://github.com/login/oauth/authorize",
        "tokenUrl": "https://github.com/login/oauth/access_token",
        "scope": "repo",
    }
    _api_prefix = "api/v3"
    _accept = "application/vnd.github+json"
    _list_filters: ClassVar[Mapping[str, str]] = {
        "sort": "pushed",
        "affiliation": "owner,collaborator,organization_member",
    }
    _updated_key = "pushed_at"

    def api_base_for_host(self, host: str) -> str:
        if _host(host) == self.default_host:
            return "https://api.github.com"
        return super().api_base_for_host(host)


class GitLabProvider(_GitHost):
    id, label, default_host = "gitlab", "GitLab", "gitlab.com"
    basic_auth_username = "oauth2"
    _auth: ClassVar[GitProviderAuth] = {
        "kind": "oauth",
        "authorizeUrl": "https://gitlab.com/oauth/authorize",
        "tokenUrl": "https://gitlab.com/oauth/token",
        "scope": "read_api read_repository write_repository",
    }
    _api_prefix = "api/v4"
    _repository_path = _list_path = "projects"
    _accept = None
    _nested_path = True
    _list_filters: ClassVar[Mapping[str, str]] = {
        "membership": "true",
        "order_by": "last_activity_at",
        "sort": "desc",
        "statistics": "true",
    }
    _get_filters: ClassVar[Mapping[str, str]] = {"statistics": "true"}

    def _normalize(self, raw: Mapping[str, object], host: str) -> GitRepository | None:
        name = _string(raw.get("path_with_namespace"))
        url = _string(raw.get("http_url_to_repo"))
        if not name or not url:
            return None
        visibility = _string(raw.get("visibility"))
        statistics = raw.get("statistics")
        size = (
            _number(statistics.get("repository_size"))
            if isinstance(statistics, Mapping)
            else None
        )
        return {
            "fullName": name,
            "url": url,
            "private": visibility != "public" if visibility is not None else None,
            "defaultBranch": _string(raw.get("default_branch")),
            "sizeKb": floor(size / 1024 + 0.5) if size is not None else None,
            "updatedAt": _string(raw.get("last_activity_at")),
            "description": _string(raw.get("description")),
        }


class GiteaProvider(_GitHost):
    id, label, default_host = "gitea", "Gitea", "gitea.com"
    _auth: ClassVar[GitProviderAuth] = {
        "kind": "oauth",
        "authorizeUrl": "https://gitea.com/login/oauth/authorize",
        "tokenUrl": "https://gitea.com/login/oauth/access_token",
        "scope": "write:repository",
    }
    _api_prefix = "api/v1"
    _page_size_key = "limit"
    _auth_scheme = "token"


class SmolForgeProvider(_GitHost):
    id, label, default_host = "smolforge", "SmolForge", "forge.smol.ai"
    basic_auth_username = None
    _auth: ClassVar[GitProviderAuth] = {
        "kind": "pat",
        "tokensUrl": "https://forge.smol.ai/settings/tokens",
    }
    _api_prefix = "api"
    _list_path = "repos"

    def _list_body(self, response: object) -> object:
        return response.get("repositories") if isinstance(response, Mapping) else None

    def _get_body(self, response: object) -> object:
        if not isinstance(response, Mapping):
            return None
        repository = response.get("repository")
        return repository if repository is not None else response

    def _normalize(self, raw: Mapping[str, object], host: str) -> GitRepository | None:
        account = raw.get("owner")
        owner = (
            _string(account.get("username")) if isinstance(account, Mapping) else None
        )
        name = _string(raw.get("name"))
        if not owner or not name:
            return None
        visibility = _string(raw.get("visibility"))
        return {
            "fullName": f"{owner}/{name}",
            "url": f"https://{_host(host)}/{quote(owner, safe='')}/{quote(name, safe='')}.git",
            "private": visibility != "public" if visibility is not None else None,
            "defaultBranch": _string(raw.get("default_branch")),
            "sizeKb": None,
            "updatedAt": _string(raw.get("updated_at"))
            or _string(raw.get("created_at")),
            "description": _string(raw.get("description")),
        }
