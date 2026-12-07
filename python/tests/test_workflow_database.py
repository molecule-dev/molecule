"""Explicit workflow transitions, callback ordering, and transactional history."""

import asyncio
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.workflow_database import (
    DatabaseWorkflow,
    WorkflowGuardRejectedError,
)
from molecule_api.database import DataStore
from molecule_api.server import create_app
from molecule_api.workflow import Workflows


def _fixture(database):
    bonds = BondRegistry()
    bonds.bond("database", database)
    operations = Workflows(bonds)
    provider = DatabaseWorkflow(database)
    operations.set_provider(provider)
    return create_app(bonds, []), operations, provider.handlers


async def test_workflow_callback_order_and_persisted_snapshots(resource_database):
    app, workflows, handlers = _fixture(resource_database)
    fired = []

    async def approved(context):
        fired.append("guard")
        return context["data"].get("approved") is True

    def exit_state(context):
        fired.append("exit")
        context["data"]["exit"] = context["fromState"]

    async def do_approve(context):
        fired.append("action")
        context["data"]["processed"] = context["workflow"]["name"]

    def enter_state(context):
        fired.append("enter")
        context["data"]["enter"] = context["toState"]

    handlers.register_guard("approval", approved)
    handlers.register_action("approve", do_approve)
    handlers.register_hook("leave", exit_state)
    handlers.register_hook("arrive", enter_state)
    async with app.router.lifespan_context(app):
        workflow = await workflows.create_workflow(
            {
                "name": "Review document",
                "initialState": "draft",
                "states": {
                    "draft": {
                        "onExit": "leave",
                        "transitions": {
                            "review": {
                                "target": "reviewed",
                                "guard": "approval",
                                "action": "approve",
                            }
                        },
                    },
                    "reviewed": {
                        "onEnter": "arrive",
                        "transitions": {"archive": {"target": "archived"}},
                    },
                    "archived": {"transitions": {}, "final": True},
                },
            }
        )
        assert (
            workflows.has_provider()
            and (await workflows.get_workflow(workflow["id"])) == workflow
        )
        assert (await workflows.list_workflows())[0] == workflow
        assert await workflows.get_workflow("non-uuid") is None
        instance = await workflows.start_instance(
            workflow["id"], {"document": "fixture"}
        )
        key = instance["id"]
        assert await workflows.get_state(key) == "draft" and fired == []
        assert await workflows.get_available_actions(key) == ["review"]
        with pytest.raises(WorkflowGuardRejectedError) as denial:
            await workflows.transition(key, "review", {"approved": False})
        assert denial.value.instance_id == key and denial.value.guard == "approval"
        assert (
            await workflows.get_instance(key)
        ) == instance and await workflows.get_history(key) == []
        updated = await workflows.transition(key, "review", {"approved": True})
        assert fired == ["guard", "guard", "exit", "action", "enter"]
        assert updated["state"] == "reviewed" and updated["data"] == {
            "document": "fixture",
            "approved": True,
            "processed": "Review document",
            "exit": "draft",
            "enter": "reviewed",
        }
        await workflows.transition(key, "archive")
        events = await workflows.get_history(key)
        assert [
            (event["action"], event["fromState"], event["toState"]) for event in events
        ] == [
            ("review", "draft", "reviewed"),
            ("archive", "reviewed", "archived"),
        ]
        assert events[0]["data"] == {"approved": True} and "data" not in events[1]
        assert events[0]["createdAt"] < events[1]["createdAt"]
        assert await workflows.get_available_actions(key) == []


async def test_workflow_rolls_back_and_serializes_transitions(resource_database):
    app, workflows, handlers = _fixture(resource_database)
    store = DataStore(resource_database)
    calls = []

    async def failing_action(context):
        await store.create(
            "workflow_events",
            {
                "id": str(uuid4()),
                "instanceId": context["instanceId"],
                "action": "rollback-test",
                "fromState": context["fromState"],
                "toState": context["toState"],
            },
        )
        raise RuntimeError("fixture failed")

    def exit_state(context):
        calls.append(context["action"])

    async def succeed(context):
        await asyncio.sleep(0)
        context["data"]["committed"] = True

    handlers.register_hook("exit", exit_state)
    handlers.register_action("fail", failing_action)
    handlers.register_action("finish", succeed)
    async with app.router.lifespan_context(app):
        workflow = await workflows.create_workflow(
            {
                "name": "Concurrent updates",
                "initialState": "initial",
                "states": {
                    "initial": {
                        "onExit": "exit",
                        "transitions": {
                            "missing": {"target": "unavailable"},
                            "fail": {"target": "done", "action": "fail"},
                            "finish": {"target": "done", "action": "finish"},
                        },
                    },
                    "unavailable": {"onEnter": "not-configured", "transitions": {}},
                    "done": {"transitions": {}},
                },
            }
        )
        key = (await workflows.start_instance(workflow["id"]))["id"]
        with pytest.raises(LookupError, match="onEnter handler"):
            await workflows.transition(key, "missing")
        assert calls == []
        with pytest.raises(RuntimeError, match="fixture failed"):
            await workflows.transition(key, "fail")
        assert (
            await workflows.get_state(key) == "initial"
            and await workflows.get_history(key) == []
        )
        results = await asyncio.gather(
            *(workflows.transition(key, "finish") for _ in range(5)),
            return_exceptions=True,
        )
        assert sum(isinstance(result, dict) for result in results) == 1
        assert sum(isinstance(result, ValueError) for result in results) == 4
        assert calls == ["fail", "finish"]
        assert [event["action"] for event in await workflows.get_history(key)] == [
            "finish"
        ]
        assert (await workflows.get_instance(key))["data"] == {"committed": True}

        await store.update(
            "workflow_events", {"data": ["old", "malformed"]}, instanceId=key
        )
        assert "data" not in (await workflows.get_history(key))[0]
