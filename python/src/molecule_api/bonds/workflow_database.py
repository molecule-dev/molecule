"""Transactional workflow definitions, registered callbacks, and history."""

import json
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime, timedelta
from inspect import isawaitable
from typing import TypedDict, cast
from uuid import uuid4

from molecule_api.database import Database, DataStore, Row
from molecule_api.i18n import I18n, interpolate
from molecule_api.session import resource_id
from molecule_api.workflow import (
    StateDefinition,
    Workflow,
    WorkflowDefinition,
    WorkflowEvent,
    WorkflowInstance,
)

_WORKFLOWS = "workflows"
_INSTANCES = "workflow_instances"
_EVENTS = "workflow_events"
_ERROR_MESSAGES = {
    "instanceNotFound": "Workflow instance '{{instanceId}}' not found",
    "workflowNotFound": "Workflow '{{workflowId}}' not found",
    "invalidState": "State '{{state}}' not found in workflow definition",
    "invalidAction": "Action '{{action}}' is not available from state '{{state}}'",
    "guardRejected": "Transition '{{action}}' on instance '{{instanceId}}' was blocked by guard '{{guard}}'",
    "guardNotRegistered": (
        "Guard '{{guard}}' is referenced by this transition but no handler is registered. "
        "Register it with registerGuard('{{guard}}', fn)."
    ),
    "actionNotRegistered": (
        "Action handler '{{key}}' is referenced by this transition but no handler is registered. "
        "Register it with registerAction('{{key}}', fn)."
    ),
    "hookNotRegistered": (
        "{{kind}} hook '{{key}}' is referenced by this state but no handler is registered. "
        "Register it with registerHook('{{key}}', fn)."
    ),
}


def _error_message(locale: I18n | None, code: str, **values: str) -> str:
    default = _ERROR_MESSAGES[code]
    if locale is not None:
        return locale.translate(f"workflow.error.{code}", values, default=default)
    return interpolate(default, values)


class WorkflowContext(TypedDict):
    instanceId: str
    workflowId: str
    action: str
    fromState: str
    toState: str
    data: dict[str, object]
    workflow: Workflow


type Guard = Callable[[WorkflowContext], bool | Awaitable[bool]]
type Action = Callable[[WorkflowContext], None | Awaitable[None]]


class WorkflowGuardRejectedError(Exception):
    def __init__(
        self, instance_id: str, action: str, guard: str, *, locale: I18n | None = None
    ) -> None:
        self.instance_id = instance_id
        self.action = action
        self.guard = guard
        super().__init__(
            _error_message(
                locale,
                "guardRejected",
                action=action,
                guard=guard,
                instanceId=instance_id,
            )
        )


class WorkflowHandlers:
    """Registered application callables referenced by stable names in stored definitions."""

    def __init__(self) -> None:
        self._guards: dict[str, Guard] = {}
        self._actions: dict[str, Action] = {}
        self._hooks: dict[str, Action] = {}

    def register_guard(self, key: str, handler: Guard) -> None:
        self._guards[key] = handler

    def register_action(self, key: str, handler: Action) -> None:
        self._actions[key] = handler

    def register_hook(self, key: str, handler: Action) -> None:
        self._hooks[key] = handler

    def get_guard(self, key: str) -> Guard | None:
        return self._guards.get(key)

    def get_action(self, key: str) -> Action | None:
        return self._actions.get(key)

    def get_hook(self, key: str) -> Action | None:
        return self._hooks.get(key)

    def has_guard(self, key: str) -> bool:
        return key in self._guards

    def has_action(self, key: str) -> bool:
        return key in self._actions

    def has_hook(self, key: str) -> bool:
        return key in self._hooks

    def clear_workflow_handlers(self) -> None:
        self._guards.clear()
        self._actions.clear()
        self._hooks.clear()


def _datetime(value: datetime | str) -> datetime:
    moment = datetime.fromisoformat(value) if isinstance(value, str) else value
    return moment.replace(tzinfo=moment.tzinfo or UTC).astimezone(UTC)


def _stamp(value: datetime | str) -> str:
    return _datetime(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _object(value: object) -> dict[str, object]:
    while isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        raise TypeError("Stored workflow data must be a JSON object")
    return value


def _definition(row: Row) -> Workflow:
    return {
        "id": row["id"],
        "name": row["name"],
        "initialState": row["initialState"],
        "states": cast(dict[str, StateDefinition], _object(row["states"])),
        "createdAt": _stamp(row["createdAt"]),
        "updatedAt": _stamp(row["updatedAt"]),
    }


def _instance(row: Row) -> WorkflowInstance:
    return {
        "id": row["id"],
        "workflowId": row["workflowId"],
        "state": row["state"],
        "data": _object(row["data"]),
        "createdAt": _stamp(row["createdAt"]),
        "updatedAt": _stamp(row["updatedAt"]),
    }


def _event(row: Row) -> WorkflowEvent:
    event: WorkflowEvent = {
        "id": row["id"],
        "instanceId": row["instanceId"],
        "action": row["action"],
        "fromState": row["fromState"],
        "toState": row["toState"],
        "createdAt": _stamp(row["createdAt"]),
    }
    if row["data"] is not None:
        try:
            event["data"] = _object(row["data"])
        except (RecursionError, TypeError, ValueError):
            pass
    return event


class DatabaseWorkflow:
    name = "database"
    migration = "workflow.sql"

    def __init__(
        self,
        database: Database,
        handlers: WorkflowHandlers | None = None,
        *,
        locale: I18n | None = None,
    ) -> None:
        self._store = DataStore(database)
        self.handlers = handlers if handlers is not None else WorkflowHandlers()
        self._locale = locale

    def set_default_workflow_locale(self, locale: I18n) -> None:
        if self._locale is None:
            self._locale = locale

    async def create_workflow(self, definition: WorkflowDefinition) -> Workflow:
        row = await self._store.create(_WORKFLOWS, {"id": str(uuid4()), **definition})
        return _definition(row)

    async def get_workflow(self, workflow_id: str) -> Workflow | None:
        identifier = resource_id(workflow_id)
        if identifier is None:
            return None
        row = await self._store.find_one(_WORKFLOWS, id=identifier)
        return _definition(row) if row else None

    async def list_workflows(self) -> list[Workflow]:
        rows = await self._store.find_many(
            _WORKFLOWS, order_by="createdAt", descending=True, limit=None
        )
        return [_definition(row) for row in rows]

    async def _require_workflow(self, workflow_id: str) -> Workflow:
        if (workflow := await self.get_workflow(workflow_id)) is None:
            raise LookupError(
                _error_message(self._locale, "workflowNotFound", workflowId=workflow_id)
            )
        return workflow

    async def start_instance(
        self, workflow_id: str, data: Mapping[str, object] | None = None
    ) -> WorkflowInstance:
        workflow = await self._require_workflow(workflow_id)
        row = await self._store.create(
            _INSTANCES,
            {
                "id": str(uuid4()),
                "workflowId": workflow["id"],
                "state": workflow["initialState"],
                "data": dict(data or {}),
            },
        )
        return _instance(row)

    async def get_instance(self, instance_id: str) -> WorkflowInstance | None:
        identifier = resource_id(instance_id)
        if identifier is None:
            return None
        row = await self._store.find_one(_INSTANCES, id=identifier)
        return _instance(row) if row else None

    async def _require_instance(self, instance_id: str) -> WorkflowInstance:
        if (instance := await self.get_instance(instance_id)) is None:
            raise self._missing_instance(instance_id)
        return instance

    def _missing_instance(self, instance_id: str) -> LookupError:
        return LookupError(
            _error_message(self._locale, "instanceNotFound", instanceId=instance_id)
        )

    def _handler(self, kind: str, key: str | None) -> Action | None:
        if not key:
            return None
        handler = (
            self.handlers.get_action(key)
            if kind == "action"
            else self.handlers.get_hook(key)
        )
        if handler is None:
            error = "actionNotRegistered" if kind == "action" else "hookNotRegistered"
            raise LookupError(_error_message(self._locale, error, key=key, kind=kind))
        return handler

    async def transition(
        self, instance_id: str, action: str, data: Mapping[str, object] | None = None
    ) -> WorkflowInstance:
        identifier = resource_id(instance_id)
        async with self._store.transaction():
            row = (
                await self._store.find_one_for_update(_INSTANCES, id=identifier)
                if identifier is not None
                else None
            )
            if row is None:
                raise self._missing_instance(instance_id)
            instance = _instance(row)
            workflow = await self._require_workflow(instance["workflowId"])
            source = workflow["states"].get(instance["state"])
            if source is None:
                raise ValueError(
                    _error_message(
                        self._locale, "invalidState", state=instance["state"]
                    )
                )
            transition = source["transitions"].get(action)
            if transition is None:
                raise ValueError(
                    _error_message(
                        self._locale,
                        "invalidAction",
                        action=action,
                        state=instance["state"],
                    )
                )
            target = workflow["states"].get(transition["target"])
            context: WorkflowContext = {
                "instanceId": instance["id"],
                "workflowId": instance["workflowId"],
                "action": action,
                "fromState": instance["state"],
                "toState": transition["target"],
                "data": {**instance["data"], **(data or {})},
                "workflow": workflow,
            }
            if key := transition.get("guard"):
                guard = self.handlers.get_guard(key)
                if guard is None:
                    raise LookupError(
                        _error_message(self._locale, "guardNotRegistered", guard=key)
                    )
                allowed = guard(context)
                if isawaitable(allowed):
                    allowed = await allowed
                if not allowed:
                    raise WorkflowGuardRejectedError(
                        instance["id"], action, key, locale=self._locale
                    )

            # Resolve all names before any application handler runs.
            callbacks = (
                self._handler("onExit", source.get("onExit")),
                self._handler("action", transition.get("action")),
                self._handler("onEnter", target.get("onEnter") if target else None),
            )
            for callback in callbacks:
                if callback is not None and isawaitable(result := callback(context)):
                    await result

            now = max(
                datetime.now(UTC),
                _datetime(row["updatedAt"]) + timedelta(milliseconds=1),
            )
            updated = await self._store.update(
                _INSTANCES,
                {
                    "state": transition["target"],
                    "data": context["data"],
                    "updatedAt": now,
                },
                id=instance["id"],
            )
            if updated is None:
                raise self._missing_instance(instance_id)
            await self._store.create(
                _EVENTS,
                {
                    "id": str(uuid4()),
                    "instanceId": instance["id"],
                    "action": action,
                    "fromState": instance["state"],
                    "toState": transition["target"],
                    "data": dict(data) if data is not None else None,
                    "createdAt": now,
                },
            )
            return _instance(updated)

    async def get_state(self, instance_id: str) -> str:
        return (await self._require_instance(instance_id))["state"]

    async def get_history(self, instance_id: str) -> list[WorkflowEvent]:
        identifier = resource_id(instance_id)
        if identifier is None:
            return []
        rows = await self._store.find_many(
            _EVENTS, instanceId=identifier, order_by="createdAt", limit=None
        )
        return [_event(row) for row in rows]

    async def get_available_actions(self, instance_id: str) -> list[str]:
        instance = await self._require_instance(instance_id)
        workflow = await self._require_workflow(instance["workflowId"])
        state = workflow["states"].get(instance["state"])
        return list(state["transitions"]) if state else []
