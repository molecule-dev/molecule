"""Use Molecule's pinned tool definitions with Python-owned execution backends."""

import asyncio
import inspect
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Protocol, cast
from uuid import uuid4

from molecule_api.ai import AITool
from molecule_api.code_sandbox import DirEntry, ExecResult, Sandbox
from molecule_api.native_node import NativeNodeWorker, managed_node_packages

_PACKAGE = "@molecule/api-ai-tools"
_OPERATIONS = {
    "readFile": "read_file",
    "writeFile": "write_file",
    "readDir": "read_dir",
    "deleteFile": "delete_file",
    "run": "run",
    "readFileForUpdate": "read_file_for_update",
    "writeFileAndCheck": "write_file_and_check",
    "replaceFileAndCheck": "replace_file_and_check",
}
_ASYNC_HOOKS = {
    "onAfterWrite",
    "prepareBackgroundScript",
    "requiredSuiteEnv",
    "suiteBudget",
    "suiteRunMs",
    "onFileDiff",
    "onFileChange",
}
_TURN_HOOKS = {"outlineLargeHtml", "excludedTestTitles", "yieldOnFirstFailureFor"}
type CommandRunner = Callable[[str, Mapping[str, Any]], Awaitable[ExecResult]]
type FeedbackLoader = Callable[[], Awaitable[Mapping[str, object]]]
type FeedbackRunner = Callable[
    [
        Mapping[str, object],
        list[str],
        int,
        Callable[[Mapping[str, object]], Awaitable[None]],
        str | None,
    ],
    Awaitable[Mapping[str, object]],
]


class ToolBackend(Protocol):
    project_root: str

    async def read_file(self, path: str) -> str: ...
    async def write_file(self, path: str, content: str) -> None: ...
    async def read_dir(self, path: str) -> list[DirEntry]: ...
    async def delete_file(self, path: str) -> None: ...
    async def run(
        self, command: str, options: Mapping[str, Any] | None = None
    ) -> ExecResult: ...


class LocalToolBackend:
    """Project-confined files with an application-supplied command runner."""

    host_filesystem = True

    def __init__(
        self, project_root: str | Path, *, runner: CommandRunner | None = None
    ) -> None:
        self._root = Path(project_root).resolve(strict=True)
        if not self._root.is_dir():
            raise ValueError("The AI tool project root must be a directory")
        self.project_root = str(self._root)
        self._runner = runner

    def _path(self, path: str) -> Path:
        candidate = (self._root / path).resolve()
        if not candidate.is_relative_to(self._root):
            raise PermissionError("The path is outside the tool project")
        return candidate

    async def read_file(self, path: str) -> str:
        return await asyncio.to_thread(
            self._path(path).read_text, encoding="utf8", errors="replace"
        )

    async def write_file(self, path: str, content: str) -> None:
        def write() -> None:
            target = self._path(path)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf8")

        await asyncio.to_thread(write)

    async def read_dir(self, path: str) -> list[DirEntry]:
        def read() -> list[DirEntry]:
            return [
                {
                    "name": path.name,
                    "type": "directory"
                    if not path.is_symlink() and path.is_dir()
                    else "file",
                }
                for path in self._path(path).iterdir()
            ]

        return await asyncio.to_thread(read)

    async def delete_file(self, path: str) -> None:
        await asyncio.to_thread(self._path(path).unlink)

    async def run(
        self, command: str, options: Mapping[str, Any] | None = None
    ) -> ExecResult:
        options = dict(options or {})
        if self._runner is None:
            return {
                "stdout": "",
                "stderr": "The project has no command runner.",
                "exitCode": 126,
            }
        options["cwd"] = str(self._path(options.get("cwd", self.project_root)))
        return await self._runner(command, options)


class SandboxToolBackend:
    def __init__(self, sandbox: Sandbox, project_root: str = "/workspace") -> None:
        path = PurePosixPath(project_root)
        if not path.is_absolute() or ".." in path.parts:
            raise ValueError("The sandbox tool root must be an absolute sandbox path")
        self.project_root = str(path)
        self._sandbox = sandbox

    async def read_file(self, path: str) -> str:
        return await self._sandbox.read_file(path)

    async def write_file(self, path: str, content: str) -> None:
        await self._sandbox.write_file(path, content)

    async def read_dir(self, path: str) -> list[DirEntry]:
        return await self._sandbox.read_dir(path)

    async def delete_file(self, path: str) -> None:
        await self._sandbox.delete_file(path)

    async def run(
        self, command: str, options: Mapping[str, Any] | None = None
    ) -> ExecResult:
        options = dict(options or {})
        if budget := options.pop("budgetMs", None):
            options["timeout"] = min(budget, options.get("timeout", budget))
        return await self._sandbox.exec(command, options)


@dataclass
class _ToolBinding:
    backend: ToolBackend
    hooks: Mapping[str, Callable[..., object]]

    @property
    def wire(self) -> dict[str, object]:
        return {
            "projectRoot": self.backend.project_root,
            "hostFs": bool(getattr(self.backend, "host_filesystem", False)),
            "methods": [
                name
                for name, method in _OPERATIONS.items()
                if callable(getattr(self.backend, method, None))
            ],
            "hooks": list(self.hooks),
        }


class NativeToolSet:
    def __init__(
        self,
        provider: "NativeAiTools",
        key: str,
        session: str,
        descriptors: list[dict[str, Any]],
    ) -> None:
        self._provider = provider
        self._key = key
        self._session = session
        self.tools = [self._bind(descriptor) for descriptor in descriptors]

    def _bind(self, descriptor: dict[str, Any]) -> AITool:
        async def execute(arguments: object) -> object:
            return await self.execute(descriptor["name"], arguments)

        return cast(AITool, {**descriptor, "execute": execute})

    async def execute(self, name: str, arguments: object) -> object:
        binding = self._provider._bindings[self._key]
        turn: dict[str, object] = {}
        for hook in _TURN_HOOKS.intersection(binding.hooks):
            ids = arguments if isinstance(arguments, dict) else {}
            values = (
                (str(ids.get("task_id", "")),)
                if hook == "yieldOnFirstFailureFor"
                else ()
            )
            turn[hook] = await self._provider._invoke(binding.hooks[hook], values)
        return await self._provider._worker.call(
            "tools.execute", (self._session, name, arguments, turn), timeout=660
        )

    async def close(self) -> None:
        if self._provider._bindings.pop(self._key, None) is not None:
            await self._provider._worker.call("tools.close", (self._session,))


@dataclass
class _FeedbackBinding:
    load: FeedbackLoader
    run: FeedbackRunner
    observe: Callable[[Mapping[str, object]], object] | None


class PlaywrightFeedback:
    def __init__(self, provider: "NativeAiTools", key: str, session: str) -> None:
        self._provider = provider
        self._key = key
        self._session = session

    async def _call(self, method: str, *args: object) -> Any:
        return await self._provider._worker.call(
            "feedback.operation", (self._session, method, args), timeout=660
        )

    async def changed(self, paths: Sequence[str]) -> None:
        await self._call("changed", paths)

    async def check(self, *, failed_only: bool = False) -> list[dict[str, object]]:
        return await self._call("check", {"failedOnly": failed_only})

    async def failing_specs(self) -> list[str]:
        return await self._call("failingSpecs")

    async def revision(self) -> int:
        return await self._call("revision")

    async def record(
        self, results: Sequence[Mapping[str, object]], revision: int
    ) -> None:
        await self._call("record", results, revision)

    async def close(self) -> None:
        if self._key in self._provider._feedback:
            try:
                await self._call("close")
            finally:
                self._provider._feedback.pop(self._key, None)


class NativeAiTools:
    def __init__(self, node_packages: str | Path | None = None) -> None:
        packages = node_packages or managed_node_packages(
            _PACKAGE, "AI_TOOLS_NODE_PACKAGES"
        )
        if packages is None:
            raise ValueError("AI tools require their managed Node package")
        self._bindings: dict[str, _ToolBinding] = {}
        self._feedback: dict[str, _FeedbackBinding] = {}
        self._worker = NativeNodeWorker(
            "ai_tools_worker.mjs",
            packages,
            callbacks={
                "backend": self._backend_call,
                "hook": self._hook_call,
                "feedback.load": self._feedback_load,
                "feedback.run": self._feedback_run,
                "feedback.result": self._feedback_result,
            },
        )

    @staticmethod
    async def _invoke(
        callback: Callable[..., object], values: Sequence[object]
    ) -> object:
        output = callback(*values)
        return await output if inspect.isawaitable(output) else output

    async def _backend_call(
        self, key: str, operation: str, values: list[Any]
    ) -> object:
        binding = self._bindings[key]
        if operation == "run" and (guard := binding.hooks.get("blockCommand")):
            options = values[1] if len(values) > 1 and values[1] is not None else {}
            decision = await self._invoke(
                guard, (values[0], options.get("cwd", binding.backend.project_root))
            )
            if decision:
                return {"stdout": "", "stderr": str(decision), "exitCode": 126}
        return await self._invoke(
            getattr(binding.backend, _OPERATIONS[operation]), values
        )

    async def _hook_call(self, key: str, hook: str, values: list[object]) -> object:
        return await self._invoke(self._bindings[key].hooks[hook], values)

    async def _feedback_load(self, key: str) -> object:
        return await self._feedback[key].load()

    async def _feedback_run(
        self,
        key: str,
        run: str,
        spec: dict[str, object],
        sources: list[str],
        revision: int,
        last_run: str | None,
    ) -> object:
        async def emit(result: Mapping[str, object]) -> None:
            await self._worker.call("feedback.emit", (run, result))

        return await self._feedback[key].run(spec, sources, revision, emit, last_run)

    async def _feedback_result(self, key: str, result: Mapping[str, object]) -> None:
        if observe := self._feedback[key].observe:
            await self._invoke(observe, (result,))

    async def utilities(self) -> list[str]:
        return await self._worker.call("describe")

    async def utility(self, name: str, *arguments: object) -> Any:
        return await self._worker.call("utility", (name, arguments))

    async def build_tools(
        self, backend: ToolBackend, config: Mapping[str, object] | None = None
    ) -> NativeToolSet:
        settings = {}
        hooks = {}
        for name, value in (config or {}).items():
            if callable(value):
                if name not in _ASYNC_HOOKS | _TURN_HOOKS | {"blockCommand"}:
                    raise ValueError(f"Unknown AI tool hook {name}")
                hooks[name] = value
            else:
                settings[name] = value
        key = uuid4().hex
        binding = self._bindings[key] = _ToolBinding(backend, hooks)
        try:
            result = await self._worker.call(
                "tools.build", (key, binding.wire, settings)
            )
            return NativeToolSet(self, key, result["id"], result["tools"])
        except BaseException:
            self._bindings.pop(key, None)
            raise

    async def discover_skills(self, backend: ToolBackend) -> list[dict[str, str]]:
        key = uuid4().hex
        binding = self._bindings[key] = _ToolBinding(backend, {})
        try:
            return await self._worker.call("skills.discover", (key, binding.wire))
        finally:
            self._bindings.pop(key, None)

    async def read_feedback_sources(
        self, backend: ToolBackend, roots: Sequence[str], suite_files: Sequence[str]
    ) -> list[dict[str, str]]:
        key = uuid4().hex
        binding = self._bindings[key] = _ToolBinding(backend, {})
        try:
            return await self._worker.call(
                "feedback.readSources", (key, binding.wire, roots, suite_files)
            )
        finally:
            self._bindings.pop(key, None)

    async def run_playwright_feedback(
        self,
        backend: ToolBackend,
        spec: Mapping[str, object],
        source_files: Sequence[str],
        revision: int,
        *,
        command_template: str,
        options: Mapping[str, object] | None = None,
    ) -> dict[str, object]:
        key = uuid4().hex
        binding = self._bindings[key] = _ToolBinding(backend, {})
        try:
            return await self._worker.call(
                "feedback.runNative",
                (
                    key,
                    binding.wire,
                    spec,
                    source_files,
                    revision,
                    {**(options or {}), "commandTemplate": command_template},
                ),
                timeout=660,
            )
        finally:
            self._bindings.pop(key, None)

    async def create_playwright_feedback(
        self,
        load: FeedbackLoader,
        run: FeedbackRunner,
        *,
        on_result: Callable[[Mapping[str, object]], object] | None = None,
    ) -> PlaywrightFeedback:
        key = uuid4().hex
        self._feedback[key] = _FeedbackBinding(load, run, on_result)
        try:
            session = await self._worker.call(
                "feedback.open", (key, on_result is not None)
            )
            return PlaywrightFeedback(self, key, session)
        except BaseException:
            self._feedback.pop(key, None)
            raise

    async def close(self) -> None:
        await self._worker.close()
        self._bindings.clear()
        self._feedback.clear()
