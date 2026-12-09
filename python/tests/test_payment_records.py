"""Check payment catalog and transaction ownership against each SQL bond."""

import asyncio
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from molecule_api.project import from_environment
from molecule_api.resource_schema import safe_parse
from molecule_api.resources.payment_records import (
    PaymentCreateProps,
    PaymentPlans,
    PaymentProps,
    PaymentRecordConflictError,
    PaymentUpdateProps,
    get_period_time,
    resource,
)
from molecule_api.server import PAYMENT


def test_plan_prices_registration_and_period_lengths():
    plans = PaymentPlans()
    stripe = plans.find_plan("stripeMonthly")
    assert stripe["platformKey"] == "stripe"
    assert plans.get_default_plan()["planKey"] == ""
    assert len(plans.get_all_plans()) == 7
    plans.register_plans(
        {
            "team": {
                **stripe,
                "planKey": "team",
                "platformProductId": "prod_team",
                "platformPriceIds": ["price_team"],
            }
        }
    )
    assert plans.find_plan_by_product_id("price_team")["planKey"] == "team"
    assert plans.find_plan_by_product_id("prod_team")["planKey"] == "team"
    assert plans.find_plan_by_product_id("") is None
    assert PaymentPlans().find_plan("team") is None
    day = 24 * 60 * 60 * 1000
    assert get_period_time("year", now=datetime(2024, 2, 29, tzinfo=UTC)) == 366 * day
    assert (
        get_period_time("month", now=datetime(2024, 2, 29, tzinfo=UTC))
        == 366 * day // 12
    )
    assert get_period_time("") == 0


async def test_payment_transactions_have_one_owner_and_platform_scope(
    resource_database,
):
    app = from_environment(resource_database, [PAYMENT])
    first, second = str(uuid4()), str(uuid4())
    async with app.router.lifespan_context(app):
        payments = app.state.bonds.get("paymentRecords")
        assert app.state.bonds.get("plans").get_default_plan()["planKey"] == ""
        entry = {
            "userId": first,
            "platformKey": "stripe",
            "transactionId": "subscription",
            "productId": "pro",
            "data": {"customerId": "owned"},
        }
        results = await asyncio.gather(
            payments.store(entry),
            payments.store({**entry, "userId": second}),
            return_exceptions=True,
        )
        assert sum(result is None for result in results) == 1
        assert (
            sum(isinstance(result, PaymentRecordConflictError) for result in results)
            == 1
        )
        winner = first if results[0] is None else second
        other = second if winner == first else first
        assert await payments.find_by_transaction("stripe", "subscription") == {
            "userId": winner
        }
        assert await payments.find_by_customer_data(
            "stripe", "customerId", "owned"
        ) == {"userId": winner}
        assert await payments.find_by_user_id(winner, "stripe") == {
            "data": {"customerId": "owned"},
            "transactionId": "subscription",
        }
        assert await payments.find_by_user_id(other, "stripe") is None
        await payments.store(
            {**entry, "platformKey": "apple", "userId": other, "data": "opaque"}
        )
        assert await payments.find_by_user_id(other, "apple") == {
            "data": "opaque",
            "transactionId": "subscription",
        }
        assert (
            await payments.find_by_customer_data("apple", "customerId", "owned") is None
        )
        await payments.delete_by_user_id(winner)
        assert await payments.find_by_transaction("stripe", "subscription") is None
        assert await payments.find_by_transaction("apple", "subscription") == {
            "userId": other
        }


async def test_original_payment_catalog_schemas_and_store(
    resource_database, run_original_resource_database
):
    first = "11111111-2222-4555-8222-111111111111"
    second = "22222222-3333-4555-8222-222222222222"
    payment = {
        "userId": first,
        "platformKey": "stripe",
        "transactionId": "subscription",
        "productId": "prod_team",
        "data": {"customerId": "fixture-customer", "details": {"tax": 20}},
        "receipt": "fixture-receipt",
    }
    props = {**payment, "id": second, "createdAt": "date", "updatedAt": "date"}
    cases = [
        ["props", props],
        ["props", {**props, "platformKey": "unsupported"}],
        [
            "create",
            {key: value for key, value in props.items() if key != "platformKey"},
        ],
        ["create", {**props, "userId": "wrong"}],
        ["update", {"data": {"paid": True}, "receipt": "fixture", "ignored": 1}],
        ["update", {"receipt": None}],
        ["update", {}],
    ]
    expected = await run_original_resource_database(
        "payment",
        r"""
        try {
          const {bond} = await import('@molecule/api-bond');
          const events = [];
          bond('analytics', {track: async event => {
            if (event.name.startsWith('payment.record_')) events.push(event);
          }});
          const {planService: plans, paymentRecordService: records} = provider;
          const {resource, propsSchema, createPropsSchema, updatePropsSchema} = provider;
          const {payment, second} = data;
          const defaults = plans.getAllPlans();
          const custom = {...provider.stripeMonthly, planKey:'team', platformProductId:'prod_team',
            platformPriceIds:['price_team'], alias:'legacy', period:'week', autoRenews:false,
            capabilities:{premium:true, private:true}, shortDescription:'Team plan'};
          plans.registerPlans({team: custom});
          provider.registerPlans({local: {...provider.appleMonthly, planKey:'local',
            platformProductId:'prod_local', platformPriceIds:['price_local']}});
          const schemas = {props:propsSchema, create:createPropsSchema, update:updatePropsSchema};
          const validation = data.cases.map(([name, input]) => {
            const result = schemas[name].safeParse(input);
            return result.success ? result.data : null;
          });
          await records.store(payment);
          let conflict;
          try { await records.store({...payment, userId:second}); }
          catch (error) {
            conflict = [error.name, error.message, error.platformKey, error.transactionId];
          }
          await records.store({...payment, platformKey:'apple', userId:second});
          const found = await records.findByUserId(payment.userId, 'stripe');
          const claimed = await records.findByTransaction('stripe', payment.transactionId);
          const customer = await records.findByCustomerData('stripe', 'customerId', 'fixture-customer');
          const otherCustomer = await records.findByCustomerData('google', 'customerId', 'fixture-customer');
          const missing = await records.findByUserId(second, 'stripe');
          let payload = found.data;
          if (typeof payload === 'string') payload = JSON.parse(payload);
          let failed = false;
          try { await records.store({...payment, transactionId:'invalid', productId:null}); }
          catch { failed = true; }
          await records.deleteByUserId(payment.userId);
          const deleted = await records.findByTransaction('stripe', payment.transactionId);
          const kept = await records.findByTransaction('apple', payment.transactionId);
          const DateRef = Date;
          globalThis.Date = class extends DateRef {
            constructor(...args) { super(...(args.length ? args : ['2024-02-29T00:00:00Z'])); }
          };
          const periods = ['month','year',''].map(key => provider.getPeriodTime(key));
          console.log(JSON.stringify({
            defaults, periods, validation, conflict, name:resource.name, table:resource.tableName,
            lookup:['price_team','prod_team','price_local',''].map(key => plans.findPlanByProductId(key)),
            free:plans.getDefaultPlan(), found:{data:payload, transactionId:found.transactionId},
            claimed:{userId:claimed.userId, receipt:claimed.receipt},
            customer, otherCustomer, missing, deleted, kept:{userId:kept.userId}, failed, events,
          }));
        } finally { await pool.end(); }
        """,
        "payments.sql",
        {"payment": payment, "second": second, "cases": cases},
    )

    class AnalyticsRecorder:
        def __init__(self):
            self.events = []

        async def track(self, event):
            self.events.append(event)

        async def identify(self, _user):
            pass

        async def page(self, _page):
            pass

    analytics = AnalyticsRecorder()
    app = from_environment(
        resource_database, [PAYMENT], providers={"analytics": analytics}
    )
    async with app.router.lifespan_context(app):
        plans = app.state.bonds.get("plans")
        records = app.state.bonds.get("paymentRecords")
        defaults = plans.get_all_plans()
        plans.register_plans(
            {
                "team": {
                    **plans.find_plan("stripeMonthly"),
                    "planKey": "team",
                    "platformProductId": "prod_team",
                    "platformPriceIds": ["price_team"],
                    "alias": "legacy",
                    "period": "week",
                    "autoRenews": False,
                    "capabilities": {"premium": True, "private": True},
                    "shortDescription": "Team plan",
                }
            }
        )
        plans.register_local_plans(
            {
                "local": {
                    **plans.find_plan("appleMonthly"),
                    "planKey": "local",
                    "platformProductId": "prod_local",
                    "platformPriceIds": ["price_local"],
                }
            }
        )
        schemas = {
            "props": PaymentProps,
            "create": PaymentCreateProps,
            "update": PaymentUpdateProps,
        }
        validation = []
        for name, sample in cases:
            parsed = safe_parse(schemas[name], sample)
            if not parsed["success"]:
                validation.append(None)
                continue
            value = parsed["data"].model_dump(mode="json", exclude_unset=True)
            if name != "update" and "platformKey" not in value:
                value["platformKey"] = parsed["data"].platformKey
            validation.append(value)
        await records.store(payment)
        try:
            await records.store({**payment, "userId": second})
        except PaymentRecordConflictError as error:
            conflict = [
                type(error).__name__,
                str(error),
                error.platform_key,
                error.transaction_id,
            ]
        else:
            raise AssertionError("The other account claimed an existing payment")
        await records.store({**payment, "platformKey": "apple", "userId": second})
        found = await records.find_by_user_id(first, "stripe")
        claimed = await records.find_by_transaction("stripe", payment["transactionId"])
        persisted = await records.database.find_one("payments", platformKey="stripe")
        customer = await records.find_by_customer_data(
            "stripe", "customerId", "fixture-customer"
        )
        other_customer = await records.find_by_customer_data(
            "google", "customerId", "fixture-customer"
        )
        missing = await records.find_by_user_id(second, "stripe")
        with pytest.raises(Exception) as failure:
            await records.store(
                {**payment, "transactionId": "invalid", "productId": None}
            )
        failed = type(failure.value).__name__ in {
            "IntegrityError",
            "NotNullViolationError",
        }
        await records.drain()
        assert analytics.events == expected.pop("events")
        await records.delete_by_user_id(first)
        deleted = await records.find_by_transaction("stripe", payment["transactionId"])
        kept = await records.find_by_transaction("apple", payment["transactionId"])
        assert {
            "defaults": defaults,
            "periods": [
                get_period_time(key, now=datetime(2024, 2, 29, tzinfo=UTC))
                for key in ("month", "year", "")
            ],
            "validation": validation,
            "conflict": conflict,
            "name": resource.name,
            "table": resource.table_name,
            "lookup": [
                plans.find_plan_by_product_id(key)
                for key in ("price_team", "prod_team", "price_local", "")
            ],
            "free": plans.get_default_plan(),
            "found": found,
            "claimed": {**claimed, "receipt": persisted["receipt"]},
            "customer": customer,
            "otherCustomer": other_customer,
            "missing": missing,
            "deleted": deleted,
            "kept": kept,
            "failed": failed,
        } == expected
