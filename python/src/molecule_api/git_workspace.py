"""Discover, checkpoint, bundle, and independently restore Git repositories."""

import asyncio
import os
import re
import stat
from collections.abc import Awaitable, Callable, Sequence
from itertools import batched
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from typing import Literal, TypedDict
from urllib.parse import quote, unquote, urlsplit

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
    "core.hooksPath=/dev/null/molecule-archiver-no-hooks",
    "core.quotePath=false",
    "core.precomposeUnicode=false",
    "core.ignorecase=false",
    "diff.noprefix=false",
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
_MAX_REPORTED_FILES = 25
_SKIPPED_PROBE_DEPTH = 2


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
        git_dir = (
            await self._git(root, "rev-parse", "--absolute-git-dir")
        ).stdout.rstrip("\n")
        if root.resolve() == Path(git_dir).resolve():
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
            if ".git" in names or {"HEAD", "objects"} <= names:
                try:
                    repo = await self._describe(current, local)
                except (GitWorkspaceError, OSError, TimeoutError, ValueError):
                    result["unreadable"].append(
                        {
                            "path": local,
                            "reason": "git-refused: Could not inspect the repository",
                        }
                    )
                else:
                    result["repos"].append(repo)
                    if repo["bare"]:
                        continue
            folders = await asyncio.to_thread(
                _discovery_directories, root, children, skip, result["unreadable"]
            )
            if depth >= max_depth and folders:
                result["unreadable"].append(
                    {
                        "path": local,
                        "reason": "depth-limit: Subdirectories remain unexplored",
                    }
                )
                continue
            for child in reversed(folders):
                if child.name in skip:
                    hidden = await asyncio.to_thread(
                        _probe_skipped_directory, root, child
                    )
                    result["unreadable"].extend(hidden)
                else:
                    pending.append((child, depth + 1))
        result["repos"].sort(key=lambda repo: repo["path"])
        result["unreadable"].sort(key=lambda repo: repo["path"])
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
        if not root.is_dir() or not scratch.is_dir():
            raise ValueError("Workspace and scratch paths must be readable directories")
        mismatches: list[ReconstructionMismatch] = []

        def report(kind: str, path: str, detail: str) -> None:
            mismatches.append({"kind": kind, "path": path, "detail": detail})

        checked = 0
        archived_paths = {archive["repoPath"] for archive in archives}
        bare_roots = set()
        for archive in archives:
            name = archive["repoPath"]
            relative = PurePosixPath(name)
            if (
                relative.is_absolute()
                or ".." in relative.parts
                or relative.as_posix() != name
            ):
                report(
                    "unverifiable-repo",
                    name,
                    "Archive repository path is outside the workspace",
                )
                continue
            live = root.joinpath(*relative.parts)
            if not live.resolve().is_relative_to(root):
                report("unverifiable-repo", name, "Repository is outside the workspace")
                continue
            try:
                repo = await self._describe(live, name)
                refs = await self._reconstruction_refs(live)
                entries = (
                    await self._reconstruction_index(live) if not repo["bare"] else {}
                )
                hidden = (
                    await self._hidden_index_paths(live) if not repo["bare"] else []
                )
                mode_tracking = await self._ref(
                    live, "config", "--bool", "--get", "core.fileMode"
                )
                ignored_modes = (
                    await asyncio.to_thread(_ignored_executable_modes, live, entries)
                    if mode_tracking == "false"
                    else []
                )
                worktree = (
                    await self._ref(live, "config", "--get", "core.worktree")
                    if repo["bare"]
                    else None
                )
            except (GitWorkspaceError, OSError, TimeoutError, ValueError):
                report(
                    "unverifiable-repo", name, "Could not inspect the live repository"
                )
                continue
            if repo["bare"]:
                bare_roots.add(live.resolve())

            encoded = "%2E" if name == "." else quote(name, safe="~!*'()")
            restored = scratch / encoded
            try:
                await self.restore_repo(
                    archive["bundlePath"],
                    restored,
                    head_branch=repo["branch"],
                    detached_head=repo["branch"] is None
                    and repo["headSha"] is not None,
                )
                copy = await self._describe(restored, name)
                copy_refs = await self._reconstruction_refs(restored)
                copy_entries = (
                    await self._reconstruction_index(restored)
                    if not repo["bare"]
                    else {}
                )
            except (GitWorkspaceError, OSError, TimeoutError, ValueError):
                report(
                    "bundle-unrestorable",
                    name,
                    "Could not verify an independent restoration",
                )
                continue
            checked += 1
            if repo["headSha"] != copy["headSha"]:
                report(
                    "head-mismatch",
                    name,
                    f"Workspace HEAD {repo['headSha']} differs from archive HEAD {copy['headSha']}",
                )
            if repo["branch"] != copy["branch"]:
                report(
                    "head-mismatch",
                    name,
                    f"Workspace branch {repo['branch']} differs from archive branch {copy['branch']}",
                )

            for ref in dict.fromkeys((*refs, *copy_refs)):
                if refs.get(ref) != copy_refs.get(ref):
                    report(
                        "ref-mismatch",
                        name,
                        f"{ref} differs between workspace {refs.get(ref)} and archive {copy_refs.get(ref)}",
                    )

            changes = [
                (path, "Tracked mode, content or stage differs")
                for path in dict.fromkeys((*entries, *copy_entries))
                if entries.get(path) != copy_entries.get(path)
            ]
            changes.extend(
                (path, "The executable bit differs from the index")
                for path in ignored_modes
            )
            for path, detail in changes[:_MAX_REPORTED_FILES]:
                report("content-mismatch", (relative / path).as_posix(), detail)
            if len(changes) > _MAX_REPORTED_FILES:
                report(
                    "content-mismatch",
                    name,
                    f"{len(changes) - _MAX_REPORTED_FILES} additional tracked paths differ",
                )

            for path in hidden[:_MAX_REPORTED_FILES]:
                report(
                    "unattestable-content",
                    (relative / path).as_posix(),
                    "The file has skip-worktree or assume-unchanged state",
                )
            if len(hidden) > _MAX_REPORTED_FILES:
                report(
                    "unattestable-content",
                    name,
                    f"{len(hidden) - _MAX_REPORTED_FILES} additional paths carry hidden index flags",
                )
            if worktree:
                location = (live / worktree).resolve()
                if (
                    not location.is_relative_to(root)
                    or location.relative_to(root).as_posix() not in archived_paths
                ):
                    report(
                        "unattestable-content",
                        name,
                        "The repository has a separate working tree without an archive",
                    )
            if repo["dirty"]:
                report(
                    "uncommitted-work",
                    name,
                    "Git reports changes outside the archived HEAD",
                )

        repo_paths, complete = await asyncio.to_thread(_enumerate_repositories, root)
        if not complete:
            report(
                "enumeration-incomplete",
                ".",
                "The independent workspace enumeration could not finish",
            )
        for name in dict.fromkeys(archive["repoPath"] for archive in archives):
            if name not in repo_paths:
                report(
                    "enumeration-incomplete",
                    name,
                    "The independent enumeration did not find this archived repository",
                )
        for name in sorted(repo_paths - archived_paths):
            path = root / name
            try:
                git_dir = await self._ref(path, "rev-parse", "--absolute-git-dir")
                if git_dir and Path(git_dir).resolve() in bare_roots:
                    continue
                repo = await self._describe(path, name)
                if (
                    repo["headSha"] is None
                    and not repo["dirty"]
                    and not await self._reconstruction_refs(path)
                ):
                    continue
            except (GitWorkspaceError, OSError, TimeoutError, ValueError):
                pass
            report(
                "unarchived-repo", name, "No archive was supplied for this repository"
            )
        return {"ok": not mismatches, "mismatches": mismatches, "checkedRepos": checked}

    async def _reconstruction_refs(self, root: Path) -> dict[str, str]:
        result = await self._git(
            root, "for-each-ref", "--format=%(refname) %(objectname)"
        )
        return dict(line.split(" ", 1) for line in result.stdout.splitlines() if line)

    async def _reconstruction_index(self, root: Path) -> dict[str, str]:
        result = await self._git(root, "ls-files", "--stage", "-z")
        entries = {}
        for record in result.stdout.split("\0"):
            if not record:
                continue
            metadata, name = record.split("\t", 1)
            relative = PurePosixPath(name)
            if relative.is_absolute() or ".." in relative.parts:
                raise ValueError("Git index contains an invalid workspace path")
            entries[name] = metadata
        return entries

    async def _hidden_index_paths(self, root: Path) -> list[str]:
        result = await self._git(root, "ls-files", "-v", "-z")
        return [
            record[2:]
            for record in result.stdout.split("\0")
            if len(record) > 2
            and record[1] == " "
            and (record[0] == "S" or "a" <= record[0] <= "z")
        ]


def _ignored_executable_modes(root: Path, entries: dict[str, str]) -> list[str]:
    modes = []
    for name, metadata in entries.items():
        if not metadata.startswith("100644 "):
            continue
        try:
            mode = (root / name).lstat().st_mode
        except FileNotFoundError:
            continue
        if stat.S_ISREG(mode) and mode & stat.S_IXUSR:
            modes.append(name)
    return modes


def _discovery_directories(
    root: Path,
    children: list[Path],
    skip: frozenset[str],
    unreadable: list[UnreadableRepo],
) -> list[Path]:
    folders = []
    for child in children:
        if child.name == ".git":
            continue
        if child.is_symlink():
            if child.name in skip:
                continue
            try:
                target = child.resolve(strict=True)
                if not target.is_dir() or target.is_relative_to(root):
                    continue
            except FileNotFoundError:
                continue
            except (OSError, RuntimeError):
                pass
            unreadable.append(
                {
                    "path": child.relative_to(root).as_posix(),
                    "reason": "symlinked-directory: The target is outside the workspace or could not be searched",
                }
            )
        elif child.is_dir():
            folders.append(child)
    return folders


def _probe_skipped_directory(root: Path, folder: Path) -> list[UnreadableRepo]:
    hidden: list[UnreadableRepo] = []
    pending = [(folder, 0)]
    while pending:
        directory, depth = pending.pop()
        local = directory.relative_to(root).as_posix()
        try:
            entries = list(directory.iterdir())
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError:
            hidden.append(
                {
                    "path": local,
                    "reason": "unreadable-directory: Could not list the directory",
                }
            )
            continue
        names = {entry.name for entry in entries}
        if ".git" in names or {"HEAD", "objects"} <= names:
            hidden.append(
                {
                    "path": local,
                    "reason": f"skipped-directory: The repository is within {folder.name}",
                }
            )
        elif depth < _SKIPPED_PROBE_DEPTH:
            pending.extend(
                (entry, depth + 1)
                for entry in entries
                if not entry.is_symlink() and entry.is_dir()
            )
    return hidden


def _enumerate_repositories(root: Path) -> tuple[set[str], bool]:
    """Enumerate repository markers separately from the discovery walk."""
    paths: set[str] = set()
    complete = True

    def failed(_error: OSError) -> None:
        nonlocal complete
        complete = False

    for directory, subdirectories, files in os.walk(
        root, onerror=failed, followlinks=False
    ):
        relative = Path(directory).relative_to(root)
        if ".git" in relative.parts:
            admin = relative.parts.index(".git")
            if relative.parts[admin + 1 : admin + 2] in (("worktrees",), ("modules",)):
                subdirectories.clear()
                continue
            if relative.name == ".git":
                continue
        names = set(subdirectories) | set(files)
        if ".git" in names or {"HEAD", "objects"} <= names:
            paths.add(relative.as_posix())
    return paths, complete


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
