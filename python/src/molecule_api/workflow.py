"""Provider-neutral persisted workflows and explicit state transitions."""

from collections.abc import Mapping
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "workflow"


class TransitionDefinition(TypedDict):
    target: str
    guard: NotRequired[str]
    action: NotRequired[str]


class StateDefinition(TypedDict):
    transitions: dict[str, TransitionDefinition]
    onEnter: NotRequired[str]
    onExit: NotRequired[str]
    final: NotRequired[bool]


class WorkflowDefinition(TypedDict):
    name: str
    initialState: str
    states: dict[str, StateDefinition]


class Workflow(TypedDict):
    id: str
    name: str
    initialState: str
    states: dict[str, StateDefinition]
    createdAt: str
    updatedAt: str


class WorkflowInstance(TypedDict):
    id: str
    workflowId: str
    state: str
    data: dict[str, object]
    createdAt: str
    updatedAt: str


class WorkflowEvent(TypedDict):
    id: str
    instanceId: str
    action: str
    fromState: str
    toState: str
    data: NotRequired[dict[str, object]]
    createdAt: str


@runtime_checkable
class WorkflowProvider(Protocol):
    name: str

    async def create_workflow(self, definition: WorkflowDefinition) -> Workflow: ...
    async def get_workflow(self, workflow_id: str) -> Workflow | None: ...
    async def list_workflows(self) -> list[Workflow]: ...
    async def start_instance(
        self, workflow_id: str, data: Mapping[str, object] | None = None
    ) -> WorkflowInstance: ...
    async def get_instance(self, instance_id: str) -> WorkflowInstance | None: ...
    async def transition(
        self, instance_id: str, action: str, data: Mapping[str, object] | None = None
    ) -> WorkflowInstance: ...
    async def get_state(self, instance_id: str) -> str: ...
    async def get_history(self, instance_id: str) -> list[WorkflowEvent]: ...
    async def get_available_actions(self, instance_id: str) -> list[str]: ...


class Workflows:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: WorkflowProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> WorkflowProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, WorkflowProvider):
            raise TypeError("The workflow bond must implement WorkflowProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def create_workflow(self, definition: WorkflowDefinition) -> Workflow:
        return await self.get_provider().create_workflow(definition)

    async def get_workflow(self, workflow_id: str) -> Workflow | None:
        return await self.get_provider().get_workflow(workflow_id)

    async def list_workflows(self) -> list[Workflow]:
        return await self.get_provider().list_workflows()

    async def start_instance(
        self, workflow_id: str, data: Mapping[str, object] | None = None
    ) -> WorkflowInstance:
        return await self.get_provider().start_instance(workflow_id, data)

    async def get_instance(self, instance_id: str) -> WorkflowInstance | None:
        return await self.get_provider().get_instance(instance_id)

    async def transition(
        self, instance_id: str, action: str, data: Mapping[str, object] | None = None
    ) -> WorkflowInstance:
        return await self.get_provider().transition(instance_id, action, data)

    async def get_state(self, instance_id: str) -> str:
        return await self.get_provider().get_state(instance_id)

    async def get_history(self, instance_id: str) -> list[WorkflowEvent]:
        return await self.get_provider().get_history(instance_id)

    async def get_available_actions(self, instance_id: str) -> list[str]:
        return await self.get_provider().get_available_actions(instance_id)
