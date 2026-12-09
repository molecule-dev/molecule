"""Explicit workflow transitions, callback ordering, and transactional history."""

import asyncio
import os
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.simple_i18n import SimpleI18n
from molecule_api.bonds.workflow_database import (
    DatabaseWorkflow,
    WorkflowGuardRejectedError,
)
from molecule_api.database import DataStore
from molecule_api.i18n import I18n
from molecule_api.server import create_app
from molecule_api.workflow import Workflows


async def test_workflow_errors_match_original_and_translate(
    resource_database,
    run_original_provider,
):
    fixture = os.getenv("MOLECULE_TEST_NOTIFICATION_JS_DIR")
    if not fixture:
        pytest.skip(
            "The pinned original database and translation contracts are required"
        )
    data = {
        "workflowId": str(uuid4()),
        "instanceId": str(uuid4()),
        "missingId": str(uuid4()),
        "messages": {
            "workflow.error.invalidAction": "Action indisponible: {{action}} ({{state}})",
            "workflow.error.guardRejected": "Accès refusé: {{guard}}",
        },
        "states": {
            "draft": {
                "transitions": {
                    "guarded": {"target": "done", "guard": "approval"},
                    "missingAction": {"target": "done", "action": "record"},
                    "missingHook": {"target": "hooked"},
                },
            },
            "done": {"transitions": {}},
            "hooked": {"transitions": {}, "onEnter": "begin"},
        },
    }
    original = await run_original_provider(
        "bonds/workflow/database",
        """
        const {setStore} = await import('@molecule/api-database');
        const {getProvider} = await import('@molecule/api-i18n');
        const api = provider.provider;
        const now = new Date(0).toISOString();
        setStore({findById(table,id) {
          if (table==='workflows' && id===data.workflowId)
            return {id,initialState:'draft',name:'Fixture',states:data.states,createdAt:now,updatedAt:now};
          if (table==='workflow_instances' && id===data.instanceId)
            return {id,workflowId:data.workflowId,state:'draft',data:{},createdAt:now,updatedAt:now};
          return null;
        }});
        const describe = async run => {
          try {await run(); return null;} catch (error) {return error.message;}
        };
        const transition = action => () => api.transition(data.instanceId,action);
        const errors = [];
        errors.push(await describe(() => api.getState(data.missingId)));
        errors.push(await describe(() => api.startInstance(data.missingId)));
        for (const key of ['absent','guarded','missingAction','missingHook']) {
          errors.push(await describe(transition(key)));
        }
        provider.registerGuard('approval', () => false);
        errors.push(await describe(transition('guarded')));
        const translator = getProvider();
        for (const [key,value] of Object.entries(data.messages)) {
          translator.addTranslations('fr', {[key]:value});
        }
        translator.setLocale('fr');
        errors.push(await describe(transition('absent')), await describe(transition('guarded')));
        console.log(JSON.stringify({errors, actions:await api.getAvailableActions(data.instanceId)}));
        """,
        data,
        fixtures=(fixture,),
    )
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    workflows = Workflows(bonds)
    provider = DatabaseWorkflow(resource_database)
    workflows.set_provider(provider)
    translator = SimpleI18n()
    I18n(bonds).set_provider(translator)
    app = create_app(bonds)
    store = DataStore(resource_database)
    errors = []
    async with app.router.lifespan_context(app):
        await store.create(
            "workflows",
            {
                "id": data["workflowId"],
                "initialState": "draft",
                "name": "Fixture",
                "states": data["states"],
            },
        )
        await store.create(
            "workflow_instances",
            {
                "id": data["instanceId"],
                "workflowId": data["workflowId"],
                "state": "draft",
            },
        )
        for action in (workflows.get_state, workflows.start_instance):
            with pytest.raises(LookupError) as failure:
                await action(data["missingId"])
            errors.append(str(failure.value))
        for action in ("absent", "guarded", "missingAction", "missingHook"):
            with pytest.raises((LookupError, ValueError)) as failure:
                await workflows.transition(data["instanceId"], action)
            errors.append(str(failure.value))
        provider.handlers.register_guard("approval", lambda _: False)
        with pytest.raises(WorkflowGuardRejectedError) as denied:
            await workflows.transition(data["instanceId"], "guarded")
        errors.append(str(denied.value))
        translator.add_translations("fr", data["messages"])
        translator.set_locale("fr")
        for action, error_type in (
            ("absent", ValueError),
            ("guarded", WorkflowGuardRejectedError),
        ):
            with pytest.raises(error_type) as failure:
                await workflows.transition(data["instanceId"], action)
            errors.append(str(failure.value))
        assert {
            "errors": errors,
            "actions": sorted(await workflows.get_available_actions(data["instanceId"])),
        } == {**original, "actions": sorted(original["actions"])}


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
        with pytest.raises(LookupError, match="onEnter hook"):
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
