"""Discover, checkpoint, bundle, and independently restore Git repositories."""

import asyncio
import os
import re
import stat
from collections.abc import Awaitable, Callable, Sequence
from hashlib import file_digest
from itertools import batched
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from typing import Literal, TypedDict
from urllib.parse import unquote, urlsplit

from molecule_api.command_process import CommandResult, run_command

type GitExec = Callable[[Sequence[str], Path | None], Awaitable[CommandResult]]

DEFAULT_SKIP_DIRS = frozenset(
    {".git", "node_modules", ".pnpm-store", ".yarn", "bower_components", "__pycache__"}
)
_HERMETIC = (
    "status.showUntrackedFiles=all",
    "core.excludesFile=/dev/null",
    "core.attributesFile=/dev/null",
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.quotePath=false",
    "core.ignorecase=false",
    "diff.ignoreSubmodules=none",
    "commit.gpgSign=false",
    "protocol.ext.allow=never",
)
_CHECKPOINT_STATES = (
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-apply",
    "rebase-merge",
    "sequencer",
)
_SCP = re.compile(r"^(?:[^/@]+@)?[^/:]+:")


class GitRemote(TypedDict):
    name: str
    url: str


class DiscoveredRepo(TypedDict):
    path: str
    headSha: str | None
    branch: str | None
    remotes: list[GitRemote]
    bare: bool
    dirty: bool
    headOnRemoteTrackingRef: bool
    remotesContainingHead: list[str]


class UnreadableRepo(TypedDict):
    path: str
    reason: str


class RepoDiscovery(TypedDict):
    repos: list[DiscoveredRepo]
    unreadable: list[UnreadableRepo]


class ArchivedRepo(TypedDict):
    repoPath: str
    bundlePath: str


class ReconstructionMismatch(TypedDict):
    kind: str
    path: str
    detail: str


class ReconstructionReport(TypedDict):
    ok: bool
    mismatches: list[ReconstructionMismatch]
    checkedRepos: int


async def local_git(args: Sequence[str], cwd: Path | None) -> CommandResult:
    environment = {"GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"}
    return await run_command(
        ["git", *args], cwd=cwd, timeout=60, environment=environment
    )


class GitWorkspaceError(RuntimeError):
    def __init__(self, command: str, code: int) -> None:
        super().__init__(f"Git {command} exited with code {code}")
        self.code = code


class GitWorkspace:
    def __init__(self, execute: GitExec = local_git) -> None:
        self._exec = execute

    async def _git(
        self, cwd: Path, *args: str, check: bool = True, pin: bool = True
    ) -> CommandResult:
        settings = (
            [argument for item in _HERMETIC for argument in ("-c", item)] if pin else []
        )
        result = await self._exec([*settings, *args], cwd)
        if check and result.code != 0:
            raise GitWorkspaceError(args[0], result.code)
        return result

    async def _ref(self, root: Path, *args: str) -> str | None:
        result = await self._git(root, *args, check=False)
        return result.stdout.strip() or None if result.code == 0 else None

    async def _layout(self, root: Path) -> bool:
        result = (
            await self._git(root, "rev-parse", "--is-bare-repository")
        ).stdout.strip()
        if result == "true":
            return True
        found = (await self._git(root, "rev-parse", "--show-toplevel")).stdout.strip()
        if root.resolve() != Path(found).resolve():
            raise ValueError("Path is not the Git working-tree root")
        return False

    async def _describe(self, root: Path, path: str) -> DiscoveredRepo:
        bare = await self._layout(root)
        head = await self._ref(root, "rev-parse", "--verify", "HEAD")
        branch = await self._ref(root, "symbolic-ref", "--quiet", "--short", "HEAD")
        remote_names = (await self._git(root, "remote")).stdout.splitlines()
        remotes: list[GitRemote] = []
        tracking = []
        for name in remote_names:
            url = await self._ref(root, "remote", "get-url", "--", name)
            if url is None:
                url = await self._ref(root, "remote", "get-url", "--push", "--", name)
            if url is not None:
                remotes.append({"name": name, "url": url})
            if (
                head
                and (
                    await self._git(
                        root,
                        "for-each-ref",
                        "--format=%(refname)",
                        "--contains",
                        head,
                        f"refs/remotes/{name}/",
                    )
                ).stdout.strip()
            ):
                tracking.append(name)
        dirty = False if bare else bool(await self._status(root))
        return {
            "path": path,
            "headSha": head,
            "branch": branch,
            "remotes": remotes,
            "bare": bare,
            "dirty": dirty,
            "headOnRemoteTrackingRef": bool(tracking),
            "remotesContainingHead": tracking,
        }

    async def _filter_drivers(self, root: Path) -> set[str]:
        filters = await self._git(
            root, "config", "--name-only", "--get-regexp", r"^filter\.", check=False
        )
        if filters.code not in (0, 1):
            raise GitWorkspaceError("config", filters.code)
        return {
            name.removeprefix("filter.").rsplit(".", 1)[0]
            for name in filters.stdout.splitlines()
        }

    @staticmethod
    def _disable_filters(drivers: set[str]) -> list[str]:
        return [
            token
            for driver in sorted(drivers)
            for setting in ("clean=", "smudge=", "process=", "required=false")
            for token in ("-c", f"filter.{driver}.{setting}")
        ]

    async def _status(self, root: Path, filters: Sequence[str] | None = None) -> str:
        if filters is None:
            filters = self._disable_filters(await self._filter_drivers(root))
        result = await self._git(
            root, *filters, "status", "--porcelain=v1", "-z", "--untracked-files=all"
        )
        return result.stdout

    async def _check_worktree_filters(self, root: Path, drivers: set[str]) -> None:
        if not drivers:
            return
        files = await self._git(
            root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"
        )
        paths = files.stdout.rstrip("\0").split("\0") if files.stdout else []
        for batch in batched(paths, 32):
            attrs = await self._git(root, "check-attr", "-z", "filter", "--", *batch)
            if set(attrs.stdout.split("\0")[2::3]) & drivers:
                raise ValueError("A checkpoint cannot run configured Git filters")

    async def discover_repos(
        self,
        workspace: str | Path,
        *,
        skip_dirs: Sequence[str] | None = None,
        max_depth: int = 6,
    ) -> RepoDiscovery:
        if max_depth < 0:
            raise ValueError("Maximum Git discovery depth must be nonnegative")
        root = Path(workspace).resolve(strict=True)
        skip = DEFAULT_SKIP_DIRS if skip_dirs is None else frozenset(skip_dirs)
        result: RepoDiscovery = {"repos": [], "unreadable": []}
        pending = [(root, 0)]
        while pending:
            current, depth = pending.pop()
            local = current.relative_to(root).as_posix()
            try:
                children = await asyncio.to_thread(sorted, current.iterdir())
            except OSError:
                result["unreadable"].append(
                    {"path": local, "reason": "unreadable-directory"}
                )
                continue
            names = {child.name for child in children}
            looks_bare = {"HEAD", "objects", "refs"}.issubset(names)
            if ".git" in names or looks_bare:
                try:
                    repo = await self._describe(current, local)
                except (GitWorkspaceError, OSError, TimeoutError, ValueError):
                    result["unreadable"].append(
                        {"path": local, "reason": "invalid-repository"}
                    )
                else:
                    result["repos"].append(repo)
                    if repo["bare"]:
                        continue
            for child in reversed(children):
                if child.name == ".git" or not child.is_dir():
                    continue
                relative = child.relative_to(root).as_posix()
                if child.is_symlink():
                    result["unreadable"].append(
                        {"path": relative, "reason": "symlinked-directory"}
                    )
                elif child.name in skip:
                    if (child / ".git").exists() or (child / "HEAD").is_file():
                        result["unreadable"].append(
                            {"path": relative, "reason": "skipped-directory"}
                        )
                elif depth == max_depth:
                    result["unreadable"].append(
                        {"path": relative, "reason": "depth-limit"}
                    )
                else:
                    pending.append((child, depth + 1))
        return result

    async def checkpoint_repo(self, repo_path: str | Path, message: str) -> str | None:
        root = Path(repo_path).resolve(strict=True)
        if not message.strip():
            raise ValueError("A checkpoint requires a commit message")
        if await self._layout(root):
            raise ValueError("A bare repository has no working tree to checkpoint")
        for operation in _CHECKPOINT_STATES:
            location = (
                await self._git(root, "rev-parse", "--git-path", operation)
            ).stdout.strip()
            if (root / location).exists():
                raise ValueError("A Git operation is already in progress")
        drivers = await self._filter_drivers(root)
        filters = self._disable_filters(drivers)
        if not await self._status(root, filters):
            return None
        await self._check_worktree_filters(root, drivers)
        await self._git(root, *filters, "add", "-A", "--", ".")
        await self._git(root, *filters, "commit", "--no-verify", "-m", message)
        return await self._ref(root, "rev-parse", "--verify", "HEAD")

    async def bundle_repo(self, repo_path: str | Path, bundle_path: str | Path) -> None:
        root, destination = (
            Path(repo_path).resolve(strict=True),
            Path(bundle_path).absolute(),
        )
        await self._layout(root)
        with TemporaryDirectory(
            dir=destination.parent, prefix=".molecule-bundle-"
        ) as scratch:
            staged = Path(scratch) / "archive.bundle"
            await self._git(root, "bundle", "create", "--", str(staged), "--all")
            staged.replace(destination)

    async def verify_bundle(
        self, bundle_path: str | Path, scratch_git_dir: str | Path
    ) -> bool:
        bundle, target = Path(bundle_path).absolute(), Path(scratch_git_dir).absolute()
        if target.is_symlink() or (
            target.exists() and (not target.is_dir() or any(target.iterdir()))
        ):
            return False
        try:
            await self._git(
                target.parent, "init", "--bare", "--quiet", "--", str(target)
            )
            result = await self._git(
                target, "bundle", "verify", "--", str(bundle), check=False
            )
            return result.code == 0
        except (GitWorkspaceError, OSError, TimeoutError):
            return False

    async def restore_repo(
        self,
        bundle_path: str | Path,
        destination: str | Path,
        *,
        head_branch: str | None = None,
        detached_head: bool = False,
        bare: bool = False,
    ) -> None:
        bundle, root = Path(bundle_path).absolute(), Path(destination).absolute()
        if detached_head and head_branch is not None:
            raise ValueError("Choose a branch or detached HEAD")
        if root.is_symlink() or (
            root.exists() and (not root.is_dir() or any(root.iterdir()))
        ):
            raise ValueError("Git restore requires an empty destination")
        advertised = (
            await self._git(root.parent, "bundle", "list-heads", "--", str(bundle))
        ).stdout
        refs = {
            name: digest
            for line in advertised.splitlines()
            if " " in line
            for digest, name in [line.split(" ", 1)]
        }
        if not refs:
            raise ValueError("The bundle contains no named references")
        explicit = (
            "refs/heads/" + head_branch.removeprefix("refs/heads/")
            if head_branch
            else None
        )
        head = refs.get("HEAD")
        if explicit and explicit not in refs:
            raise ValueError("The bundle does not contain the requested branch")
        if detached_head and not head:
            raise ValueError("The bundle does not contain a detached HEAD")
        with TemporaryDirectory(
            dir=root.parent, prefix=".molecule-git-restore-"
        ) as scratch:
            staged = Path(scratch) / "repository"
            options = ("--bare",) if bare else ()
            await self._git(root.parent, "init", "--quiet", *options, "--", str(staged))
            refspecs = [f"{name}:{name}" for name in refs if name.startswith("refs/")]
            if head:
                refspecs.append("HEAD")
            await self._git(
                staged,
                "fetch",
                "--no-tags",
                "--update-head-ok",
                "--",
                str(bundle),
                *refspecs,
            )
            branch = explicit
            if branch is None and not detached_head:
                branch = next(
                    (
                        name
                        for name, digest in refs.items()
                        if name.startswith("refs/heads/") and digest == head
                    ),
                    None,
                )
            filters = (
                self._disable_filters(await self._filter_drivers(staged))
                if not bare
                else []
            )
            if branch:
                await self._git(staged, "symbolic-ref", "HEAD", branch)
                if not bare:
                    await self._git(staged, *filters, "reset", "--hard", branch)
            elif head:
                if bare:
                    await self._git(staged, "update-ref", "--no-deref", "HEAD", head)
                else:
                    await self._git(staged, *filters, "checkout", "--detach", head)
            await self._git(staged, "fsck", "--full", "--no-reflogs")
            staged.replace(root)

    async def verify_bundle_restorable(
        self, bundle_path: str | Path, scratch_dir: str | Path
    ) -> bool:
        try:
            await self.restore_repo(bundle_path, scratch_dir)
            return True
        except (GitWorkspaceError, OSError, TimeoutError, ValueError):
            return False

    async def head_on_remote(
        self,
        repo_path: str | Path,
        remote: str,
        *,
        workspace_root: str | Path | None = None,
    ) -> bool:
        root = Path(repo_path).resolve(strict=True)
        try:
            head = await self._ref(root, "rev-parse", "--verify", "HEAD")
            if head is None:
                return False
            expanded = await self._ref(root, "ls-remote", "--get-url", "--", remote)
            if expanded is None:
                return False
            if workspace_root is not None:
                kind, local = _remote_location(expanded)
                workspace = Path(workspace_root).resolve(strict=True)
                if kind == "unknown" or (
                    kind == "local"
                    and (root / local).resolve(strict=True).is_relative_to(workspace)
                ):
                    return False
            tips = await self._git(
                root, "ls-remote", "--branches", "--tags", "--", remote
            )
            return any(
                line.split("\t", 1)[0] == head for line in tips.stdout.splitlines()
            )
        except (GitWorkspaceError, OSError, TimeoutError, ValueError):
            return False

    async def verify_workspace_reconstruction(
        self,
        workspace_root: str | Path,
        archives: Sequence[ArchivedRepo],
        scratch_dir: str | Path,
    ) -> ReconstructionReport:
        root, scratch = (
            Path(workspace_root).resolve(strict=True),
            Path(scratch_dir).resolve(strict=True),
        )
        observed = await self.discover_repos(root)
        mismatches: list[ReconstructionMismatch] = [
            {
                "kind": "unverifiable-repo",
                "path": item["path"],
                "detail": item["reason"],
            }
            for item in observed["unreadable"]
        ]
        indexed = {item["repoPath"]: item for item in archives}
        if len(indexed) != len(archives):
            mismatches.append(
                {
                    "kind": "duplicate-repo",
                    "path": ".",
                    "detail": "More than one archive lists the same repository",
                }
            )
        checked = 0
        discovered = {repo["path"] for repo in observed["repos"]}
        bare_roots = {root / repo["path"] for repo in observed["repos"] if repo["bare"]}
        tracked = set()
        for extra in sorted(indexed.keys() - discovered):
            mismatches.append(
                {
                    "kind": "unverifiable-repo",
                    "path": extra,
                    "detail": "Archive does not map to a discovered repository",
                }
            )
        for repo in observed["repos"]:
            name = repo["path"]
            archive = indexed.get(name)
            if archive is None:
                mismatches.append(
                    {
                        "kind": "unarchived-repo",
                        "path": name,
                        "detail": "No bundle was supplied",
                    }
                )
                continue
            relative = PurePosixPath(name)
            live = root.joinpath(*relative.parts)
            if repo["dirty"]:
                mismatches.append(
                    {
                        "kind": "uncommitted-work",
                        "path": name,
                        "detail": "Git reports changes outside the archived HEAD",
                    }
                )
            with TemporaryDirectory(
                dir=scratch, prefix="molecule-reconstruction-"
            ) as directory:
                restored = Path(directory) / "repository"
                try:
                    await self.restore_repo(
                        archive["bundlePath"],
                        restored,
                        head_branch=repo["branch"],
                        detached_head=repo["branch"] is None,
                        bare=repo["bare"],
                    )
                    replacement = await self._describe(restored, name)
                    if (repo["headSha"], repo["branch"]) != (
                        replacement["headSha"],
                        replacement["branch"],
                    ):
                        mismatches.append(
                            {
                                "kind": "head-mismatch",
                                "path": name,
                                "detail": "HEAD differs after restore",
                            }
                        )
                    ref_command = ("for-each-ref", "--format=%(refname) %(objectname)")
                    original_refs, restored_refs = await asyncio.gather(
                        self._git(live, *ref_command), self._git(restored, *ref_command)
                    )
                    if original_refs.stdout != restored_refs.stdout:
                        mismatches.append(
                            {
                                "kind": "ref-mismatch",
                                "path": name,
                                "detail": "Git ref names or object IDs differ",
                            }
                        )
                    if not repo["bare"]:
                        flags = await self._git(live, "ls-files", "-v", "-z")
                        for record in flags.stdout.split("\0"):
                            if (
                                len(record) > 2
                                and record[1] == " "
                                and (record[0] == "S" or "a" <= record[0] <= "z")
                            ):
                                mismatches.append(
                                    {
                                        "kind": "unattestable-content",
                                        "path": (relative / record[2:]).as_posix(),
                                        "detail": "The file has skip-worktree or assume-unchanged state",
                                    }
                                )
                        index = await self._git(live, "ls-files", "--stage", "-z")
                        for entry in index.stdout.split("\0"):
                            if not entry:
                                continue
                            metadata, file = entry.split("\t", 1)
                            mode = metadata.split(" ", 1)[0]
                            path = PurePosixPath(file)
                            if path.is_absolute() or ".." in path.parts:
                                raise ValueError(
                                    "Git index contains an invalid workspace path"
                                )
                            origin, candidate = (
                                live.joinpath(*path.parts),
                                restored.joinpath(*path.parts),
                            )
                            tracked.add(origin)
                            relative_file = origin.relative_to(root).as_posix()
                            if mode == "160000":
                                if relative_file not in discovered:
                                    mismatches.append(
                                        {
                                            "kind": "unverifiable-gitlink",
                                            "path": relative_file,
                                            "detail": "The submodule has no separate repository evidence",
                                        }
                                    )
                                continue
                            if not await asyncio.to_thread(
                                _same_file, origin, candidate
                            ):
                                mismatches.append(
                                    {
                                        "kind": "content-mismatch",
                                        "path": relative_file,
                                        "detail": "Content, link target or executable bit differs after checkout",
                                    }
                                )
                except (GitWorkspaceError, OSError, TimeoutError, ValueError):
                    mismatches.append(
                        {
                            "kind": "bundle-unrestorable",
                            "path": name,
                            "detail": "Could not verify an independent restoration",
                        }
                    )
                else:
                    checked += 1
        await asyncio.to_thread(
            _check_uncovered_paths, root, tracked, bare_roots, mismatches
        )
        return {"ok": not mismatches, "mismatches": mismatches, "checkedRepos": checked}


def _same_file(source: Path, restored: Path) -> bool:
    try:
        original, copy = source.lstat(), restored.lstat()
        if stat.S_ISLNK(original.st_mode):
            return stat.S_ISLNK(copy.st_mode) and os.readlink(source) == os.readlink(
                restored
            )
        if not stat.S_ISREG(original.st_mode) or not stat.S_ISREG(copy.st_mode):
            return False
        if (original.st_size, original.st_mode & 0o111) != (
            copy.st_size,
            copy.st_mode & 0o111,
        ):
            return False
        with source.open("rb") as left, restored.open("rb") as right:
            return (
                file_digest(left, "sha256").digest()
                == file_digest(right, "sha256").digest()
            )
    except OSError:
        return False


def _check_uncovered_paths(
    root: Path,
    tracked: set[Path],
    bare_roots: set[Path],
    mismatches: list[ReconstructionMismatch],
) -> None:
    pending = [root]
    while pending:
        directory = pending.pop()
        if directory in bare_roots:
            continue
        try:
            entries = sorted(directory.iterdir())
        except OSError:
            mismatches.append(
                {
                    "kind": "unverifiable-path",
                    "path": directory.relative_to(root).as_posix(),
                    "detail": "Could not list the workspace directory",
                }
            )
            continue
        for entry in entries:
            if entry.name == ".git":
                continue
            if not entry.is_symlink() and entry.is_dir():
                pending.append(entry)
            elif entry not in tracked:
                mismatches.append(
                    {
                        "kind": "unarchived-file",
                        "path": entry.relative_to(root).as_posix(),
                        "detail": "No archived checkout contains this path",
                    }
                )


def _remote_location(value: str) -> tuple[Literal["local", "external", "unknown"], str]:
    if value.startswith(("https://", "http://", "ssh://", "git://")):
        return "external", ""
    if value.startswith("file://"):
        split = urlsplit(value)
        if split.netloc in ("", "localhost"):
            return "local", unquote(split.path)
        return "unknown", ""
    if "://" in value or "::" in value:
        return "unknown", ""
    if _SCP.match(value):
        return "external", ""
    return "local", value
