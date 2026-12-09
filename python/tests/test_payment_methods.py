"""Verify saved instruments through owner-scoped SQL and ASGI boundaries."""

import asyncio
from secrets import token_urlsafe

import httpx
import pytest
from molecule_api.bonds.capture_payments import PaymentsCapture
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.http import ApiError
from molecule_api.project import from_environment
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.server import PAYMENT_METHOD, USER

_PATH = "/api/me/payment-methods"
_HEADERS = [
    "Cache-Control",
    "RateLimit-Limit",
    "RateLimit-Remaining",
    "RateLimit-Reset",
    "Retry-After",
]


async def account(client, email):
    created = await client.post(
        "/api/users", json={"email": email, "password": "validpassword"}
    )
    assert created.status_code == 201
    data = created.json()
    return data["user"]["id"], {"Authorization": f"Bearer {data['accessToken']}"}


async def test_saved_instruments_require_the_bonded_customer_and_preserve_one_default(
    resource_database, monkeypatch
):
    seed = token_urlsafe(48)
    monkeypatch.setenv("JWT_PRIVATE_KEY", seed)
    monkeypatch.setenv("JWT_PUBLIC_KEY", seed)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    provider = PaymentsCapture()
    limiter = MemoryRateLimit(RateLimitOptions(maximum=2))
    app = from_environment(
        resource_database,
        [USER, PAYMENT_METHOD],
        providers={"rate-limit": limiter},
        named_providers={"payments": {"stripe": provider}},
    )
    base = "/api/me/payment-methods"
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        assert (await client.get(base)).status_code == 401
        member, auth = await account(client, "member@example.test")
        other, other_auth = await account(client, "other@example.test")
        service = app.state.bonds.get("payment-method")
        assert (await client.get(base, headers=auth)).json() == []
        setup = await client.post(f"{base}/setup-intent", headers=auth)
        assert setup.status_code == 201
        assert setup.headers["Cache-Control"] == "no-store"
        assert setup.headers["RateLimit-Remaining"] == "1"
        intent = setup.json()
        assert intent["provider"] == "stripe"
        retry = await client.post(f"{base}/setup-intent", headers=auth)
        assert retry.status_code == 201
        assert retry.json()["customerId"] == intent["customerId"]
        assert (
            await client.post(f"{base}/setup-intent", headers=auth)
        ).status_code == 429
        other_setup = await client.post(f"{base}/setup-intent", headers=other_auth)
        assert other_setup.status_code == 201
        assert other_setup.json()["customerId"] != intent["customerId"]
        first = provider.confirm_setup_intent(intent["id"], last4="1212")
        external_id = first.details["id"]
        with pytest.raises(ApiError) as wrong_owner:
            await service.attach_payment_method(other, external_id)
        assert wrong_owner.value.status == 404
        attachment = await service.attach_payment_method(member, external_id)
        assert attachment["providerCustomerId"] == intent["customerId"]
        assert attachment["last4"] == "1212" and attachment["isDefault"]
        assert (await service.attach_payment_method(member, external_id))[
            "id"
        ] == attachment["id"]
        second_intent = await provider.create_setup_intent(
            {"customerId": intent["customerId"]}
        )
        second = provider.confirm_setup_intent(second_intent["id"], last4="3434")
        alternate = await service.attach_payment_method(member, second.details["id"])
        assert not alternate["isDefault"]
        target = f"{base}/{alternate['id']}"
        assert (
            await client.put(f"{target}/default", headers=other_auth)
        ).status_code == 404
        assert (await client.delete(target, headers=other_auth)).status_code == 404
        assert (await client.get(base, headers=other_auth)).json() == []
        assert (await client.put(f"{target}/default", headers=auth)).json()["isDefault"]
        methods = (await client.get(base, headers=auth)).json()
        assert [method["last4"] for method in methods] == ["3434", "1212"]
        assert sum(method["isDefault"] for method in methods) == 1
        assert all("clientSecret" not in method for method in methods)
        await asyncio.gather(
            service.set_default_payment_method(member, alternate["id"]),
            service.set_default_payment_method(member, attachment["id"]),
        )
        assert (
            sum(
                method["isDefault"]
                for method in await service.list_payment_methods(member)
            )
            == 1
        )
        assert (await client.delete(target, headers=auth)).status_code == 204
        assert (await client.delete(target, headers=auth)).status_code == 404
        assert (
            provider.get_captured().payment_methods[second.details["id"]].customer_id
            is None
        )


async def test_saved_card_routes_match_original_with_live_databases(
    resource_database,
    run_original_resource_database,
    monkeypatch,
):
    requests = [
        ("GET", "", "none"),
        ("GET", "", "owner"),
        ("POST", "/setup-intent", "owner"),
        ("POST", "/setup-intent", "owner"),
        ("POST", "/setup-intent", "owner"),
        ("POST", "/setup-intent", "other"),
        ("GET", "", "owner"),
        ("GET", "", "other"),
        ("PUT", "/second/default", "other"),
        ("PUT", "/second/default", "owner"),
        ("GET", "", "owner"),
        ("DELETE", "/second", "other"),
        ("DELETE", "/second", "owner"),
        ("DELETE", "/second", "owner"),
        ("DELETE", "/invalid-id", "owner"),
        ("GET", "", "owner"),
    ]
    expected = await run_original_resource_database(
        "payment-method",
        """
        const {default: express} = await import('express');
        const {bond} = await import('@molecule/api-bond');
        Date.now = () => 1234000;
        const userIds = {
          owner: '11111111-2222-4555-8222-111111111111',
          other: '22222222-3333-4555-8222-222222222222',
        };
        const customers = new Map();
        const detach = [];
        const observedIntentKeys = [];
        function card(id) {
          return {id, customerId: 'cus_owner', brand:'visa', last4: id === 'pm_first' ? '1212' : '3434',
            expMonth: 9, expYear: 2030};
        }
        bond('payments', 'stripe', {
          providerName: 'stripe',
          async createSetupIntent(input) {
            const role = Object.keys(userIds).find(name => userIds[name] === input.metadata.userId);
            const existing = customers.get(role);
            if (existing && input.customerId !== existing) throw new Error('The customer was not reused');
            const customerId = existing ?? 'cus_' + role;
            customers.set(role, customerId);
            observedIntentKeys.push(input.idempotencyKey);
            return {id: 'seti_' + role, clientSecret: 'fixture_intent_' + role, customerId};
          },
          async getPaymentMethod(id) { return card(id); },
          async detachPaymentMethod(id) { detach.push(id); return true; },
        });
        const budgets = new Map();
        bond('rate-limit', {async consume(key) {
          const count = Math.min((budgets.get(key) ?? 0) + 1, 3);
          budgets.set(key, count);
          return {allowed: count <= 2, remaining: Math.max(0, 2-count), total: 2,
            resetAt: new Date(1294000), retryAfter: count > 2 ? 60 : undefined};
        }});
        const app = express();
        app.use((req, res, next) => {
          const userId = userIds[req.get('x-fixture-persona')];
          if (userId) res.locals.session = {userId};
          next();
        });
        for (const route of provider.routes) {
          const handlers = (route.middlewares ?? []).map(name => provider.requestHandlerMap[name]);
          app[route.method]('/api' + route.path, ...handlers, provider.requestHandlerMap[route.handler]);
        }
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => {
          server.once('listening', resolve);
          server.once('error', reject);
        });
        const output = [];
        let first, second, duplicate, ownershipRefused;
        const normalize = body => {
          if (Array.isArray(body)) return body.map(normalize);
          if (!body || typeof body !== 'object' || !('providerPaymentMethodId' in body)) return body;
          return {...body, id: body.id === first.id ? 'first' : 'second', userId: 'owner',
            createdAt: Boolean(body.createdAt)};
        };
        try {
          for (const [method, route, role] of data.requests) {
            if (output.length === 6) {
              [first, duplicate] = await Promise.all(Array.from({length: 2},
                () => provider.attachPaymentMethod(userIds.owner, 'pm_first')));
              await new Promise(resolve => setTimeout(resolve, 5));
              second = await provider.attachPaymentMethod(userIds.owner, 'pm_second');
              try { await provider.attachPaymentMethod(userIds.other, 'pm_first'); ownershipRefused = false; }
              catch (error) { ownershipRefused = error.statusCode === 404; }
              await Promise.all([
                provider.setDefaultPaymentMethod(userIds.owner, first.id),
                provider.setDefaultPaymentMethod(userIds.owner, second.id),
                provider.setDefaultPaymentMethod(userIds.owner, first.id),
              ]);
              const count = (await provider.listPaymentMethods(userIds.owner)).filter(row => row.isDefault).length;
              if (count !== 1) throw new Error('Concurrent promotion did not preserve one default');
              await provider.setDefaultPaymentMethod(userIds.owner, first.id);
            }
            const path = route.replace('/second', '/' + (second?.id ?? 'second'));
            const response = await fetch('http://127.0.0.1:' + server.address().port +
              '/api/me/payment-methods' + path, {method, headers:{'x-fixture-persona':role}});
            const type = response.headers.get('content-type') ?? '';
            const body = type.includes('application/json') ? await response.json() : null;
            output.push([response.status, response.status === 401 ? null : normalize(body),
              data.headers.map(name => response.headers.get(name))]);
          }
        } finally {
          await new Promise(resolve => server.close(resolve));
          await pool.end();
        }
        console.log(JSON.stringify({
          output, detach, ownershipRefused, duplicate: first.id === duplicate.id,
          retriedIntent: observedIntentKeys[0] === observedIntentKeys[1],
        }));
        """,
        ("payment_methods.sql", "payment_method_customers.sql"),
        {"requests": requests, "headers": _HEADERS},
    )
    seed = token_urlsafe(32)
    monkeypatch.setenv("JWT_PRIVATE_KEY", seed)
    monkeypatch.setenv("JWT_PUBLIC_KEY", seed)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    monkeypatch.setattr("molecule_api.resources.payment_methods.time", lambda: 1234)
    customer_roles = {}
    intent_keys = []
    detached = []

    class Cards:
        provider_name = "stripe"

        async def create_setup_intent(self, params):
            role = customer_roles[params["metadata"]["userId"]]
            customer = "cus_" + role
            assert params.get("customerId") is None or params["customerId"] == customer
            intent_keys.append(params["idempotencyKey"])
            return {
                "id": "seti_" + role,
                "clientSecret": "fixture_intent_" + role,
                "customerId": customer,
            }

        async def get_payment_method(self, identifier):
            return {
                "id": identifier,
                "customerId": "cus_owner",
                "brand": "visa",
                "expMonth": 9,
                "expYear": 2030,
                "last4": "1212" if identifier == "pm_first" else "3434",
            }

        async def detach_payment_method(self, identifier):
            detached.append(identifier)
            return True

    app = from_environment(
        resource_database,
        [USER, PAYMENT_METHOD],
        providers={
            "rate-limit": MemoryRateLimit(
                RateLimitOptions(maximum=2), clock=lambda: 1234
            )
        },
        named_providers={"payments": {"stripe": Cards()}},
    )
    output = []
    identifiers = {}

    def normalize(value):
        if isinstance(value, list):
            return list(map(normalize, value))
        if isinstance(value, dict) and "providerPaymentMethodId" in value:
            return {
                **value,
                "id": identifiers[value["id"]],
                "userId": customer_roles[value["userId"]],
                "createdAt": bool(value["createdAt"]),
            }
        return value

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        credentials = {"none": {}}
        users = {}
        for role in ("owner", "other"):
            users[role], credentials[role] = await account(
                client, f"{role}@example.test"
            )
            customer_roles[users[role]] = role
        client.cookies.clear()
        service = app.state.bonds.get("payment-method")
        for index, (method, path, role) in enumerate(requests):
            if index == 6:
                first, duplicate = await asyncio.gather(
                    *(
                        service.attach_payment_method(users["owner"], "pm_first")
                        for _ in range(2)
                    )
                )
                await asyncio.sleep(0.005)
                second = await service.attach_payment_method(
                    users["owner"], "pm_second"
                )
                with pytest.raises(ApiError) as incorrect:
                    await service.attach_payment_method(users["other"], "pm_first")
                assert incorrect.value.status == 404
                identifiers.update({first["id"]: "first", second["id"]: "second"})
                await asyncio.gather(
                    *(
                        service.set_default_payment_method(users["owner"], value)
                        for value in (first["id"], second["id"], first["id"])
                    )
                )
                assert (
                    sum(
                        row["isDefault"]
                        for row in await service.list_payment_methods(users["owner"])
                    )
                    == 1
                )
                await service.set_default_payment_method(users["owner"], first["id"])

            if "/second" in path:
                path = path.replace("/second", "/" + second["id"])
            response = await client.request(
                method, _PATH + path, headers=credentials[role]
            )
            body = (
                response.json()
                if response.content and response.status_code != 401
                else None
            )

            output.append(
                [
                    response.status_code,
                    normalize(body),
                    [response.headers.get(name) for name in _HEADERS],
                ]
            )
    assert expected == {
        "output": output,
        "detach": detached,
        "ownershipRefused": True,
        "duplicate": first["id"] == duplicate["id"],
        "retriedIntent": intent_keys[0] == intent_keys[1],
    }
