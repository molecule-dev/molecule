"""App-scoped payment plan catalog and race-safe SQL transaction ownership."""

import json
import os
from collections.abc import Mapping
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from molecule_api.database import DataStore
from molecule_api.i18n import I18nProvider
from molecule_api.payments import PaymentRecord, PaymentRecordOwner, Plan, StoredPayment


def get_period_time(period: str, *, now: datetime | None = None) -> int:
    """Return the current calendar year's duration, or a twelfth for a month."""
    if period not in {"month", "year"}:
        return 0
    start = now if now is not None else datetime.now(UTC)
    year_later = start.replace(year=start.year + 1, day=1) + timedelta(
        days=start.day - 1
    )
    duration = int((year_later - start).total_seconds() * 1000)
    return duration if period == "year" else (duration + 6) // 12


def _label(provider: I18nProvider | None, key: str, fallback: str) -> str:
    return provider.translate(key, default=fallback) if provider else fallback


def _default_plans(i18n: I18nProvider | None) -> dict[str, Plan]:
    plans: dict[str, Plan] = {
        "": {
            "planKey": "",
            "platformKey": "",
            "platformProductId": "",
            "alias": "",
            "period": "",
            "price": "",
            "title": _label(i18n, "payment.plan.free.title", "Free"),
            "description": _label(
                i18n,
                "payment.plan.free.description",
                "Certain features are limited. Upgrade your plan to unlock premium features.",
            ),
            "shortDescription": _label(
                i18n,
                "payment.plan.free.shortDescription",
                "Limited features and usage.",
            ),
            "capabilities": {"premium": False},
        }
    }
    stripe_id = (
        "price_prod_id"
        if os.environ.get("NODE_ENV") == "production"
        else "price_test_id"
    )
    products = {
        "stripe": (stripe_id, stripe_id, "$5", "$55"),
        "apple": (
            "molecule_monthly_early_adopter",
            "molecule_yearly_early_adopter",
            "$5.99",
            "$64.99",
        ),
        "google": ("monthly_early_adopter", "yearly_early_adopter", "$5.99", "$64.99"),
    }
    for platform, (
        monthly_id,
        yearly_id,
        monthly_price,
        yearly_price,
    ) in products.items():
        for alias, period, product, price in (
            ("monthly", "month", monthly_id, monthly_price),
            ("yearly", "year", yearly_id, yearly_price),
        ):
            key = platform + alias.title()
            plan: Plan = {
                "planKey": key,
                "platformKey": platform,
                "platformProductId": product,
                "alias": alias,
                "period": period,
                "price": price,
                "autoRenews": True,
                "title": _label(i18n, f"payment.plan.{alias}.title", alias.title()),
                "description": _label(
                    i18n,
                    "payment.plan.premium.description",
                    "Premium features and unlimited usage.",
                ),
                "capabilities": {"premium": True},
            }
            if alias == "yearly":
                plan["highlightedDescription"] = _label(
                    i18n,
                    "payment.plan.yearly.highlightedDescription",
                    "Get one month free, every year.",
                )
            plans[key] = plan
    return plans


class PaymentPlans:
    """Register product and price identifiers for the plans sold by this app."""

    def __init__(self, *, i18n: I18nProvider | None = None) -> None:
        self._plans = _default_plans(i18n)

    def register_plans(self, plans: Mapping[str, Plan]) -> None:
        self._plans.update(deepcopy(dict(plans)))

    def find_plan(self, plan_key: str) -> Plan | None:
        return deepcopy(self._plans.get(plan_key))

    def find_plan_by_product_id(self, product_id: str) -> Plan | None:
        if not product_id:
            return None
        for plan in self._plans.values():
            if plan["platformProductId"] == product_id or product_id in plan.get(
                "platformPriceIds", ()
            ):
                return deepcopy(plan)
        return None

    def get_default_plan(self) -> Plan | None:
        return self.find_plan("")

    def get_all_plans(self) -> list[Plan]:
        return deepcopy(list(self._plans.values()))


class PaymentRecordConflictError(RuntimeError):
    def __init__(self, platform_key: str, transaction_id: str) -> None:
        super().__init__("This platform transaction already has a payment record.")
        self.platform_key = platform_key
        self.transaction_id = transaction_id


class PaymentRecords:
    """Store payment records without changing the owner of an existing transaction."""

    def __init__(self, store: DataStore) -> None:
        self.database = store

    async def store(self, record: PaymentRecord) -> None:
        if not record["platformKey"] or not record["transactionId"]:
            raise ValueError(
                "The payment record requires a platform and transaction identifier."
            )
        generated = str(uuid4())
        now = datetime.now(UTC)
        payload = {**record, "id": generated, "createdAt": now, "updatedAt": now}
        if getattr(self.database.database, "provider", None) == "sqlite":
            payload["data"] = json.dumps(record["data"], separators=(",", ":"))
        stored = await self.database.create(
            "payments", payload, unique=("platformKey", "transactionId")
        )
        if stored["id"] != generated:
            raise PaymentRecordConflictError(
                record["platformKey"], record["transactionId"]
            )

    async def find_by_transaction(
        self, platform_key: str, transaction_id: str
    ) -> PaymentRecordOwner | None:
        row = await self.database.find_one(
            "payments", platformKey=platform_key, transactionId=transaction_id
        )
        return {"userId": row["userId"]} if row else None

    async def find_by_customer_data(
        self, platform_key: str, key: str, value: str
    ) -> PaymentRecordOwner | None:
        data = '"data"'
        if getattr(self.database.database, "provider", None) == "sqlite":
            # A legacy SQLite row may contain a plain string in the JSON column.
            data = 'CASE WHEN json_valid("data") THEN "data" ELSE NULL END'
        result = await self.database.database.query(
            f'SELECT "userId" FROM "payments" WHERE "platformKey" = $1 AND ({data})->>CAST($2 AS text) = $3 ORDER BY "updatedAt" DESC LIMIT 1',
            (platform_key, key, value),
        )
        return {"userId": result.rows[0]["userId"]} if result.rows else None

    async def find_by_user_id(
        self, user_id: str, platform_key: str
    ) -> StoredPayment | None:
        rows = await self.database.find_many(
            "payments",
            order_by="updatedAt",
            descending=True,
            limit=1,
            userId=user_id,
            platformKey=platform_key,
        )
        if not rows:
            return None
        row = rows[0]
        data = row["data"]
        if getattr(self.database.database, "provider", None) == "sqlite" and isinstance(
            data, str
        ):
            try:
                data = json.loads(data)
            except ValueError:
                pass
        return {
            "data": data,
            **({"transactionId": row["transactionId"]} if row["transactionId"] else {}),
        }

    async def delete_by_user_id(self, user_id: str) -> None:
        await self.database.delete("payments", userId=user_id)
