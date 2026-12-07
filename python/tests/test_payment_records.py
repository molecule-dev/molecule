"""Check payment catalog and transaction ownership against each SQL bond."""

import asyncio
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.project import from_environment
from molecule_api.resources.payment_records import (
    PaymentPlans,
    PaymentRecordConflictError,
    get_period_time,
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
