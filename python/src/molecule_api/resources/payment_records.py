"""App-scoped payment plan catalog and race-safe SQL transaction ownership."""

import json
import logging
import os
from collections.abc import Mapping
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, field_validator

from molecule_api.analytics import Analytics
from molecule_api.analytics_middleware import RequestAnalyticsTasks
from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore
from molecule_api.i18n import I18nProvider
from molecule_api.logger import Logs
from molecule_api.payments import PaymentRecord, PaymentRecordOwner, Plan, StoredPayment
from molecule_api.resource import BaseProps, Resource
from molecule_api.resource_schema import partial, pick


class PaymentFields(BaseModel):
    userId: UUID
    platformKey: Literal["", "stripe", "apple", "google"] = ""
    transactionId: str = None  # type: ignore[assignment] - optional, not nullable
    productId: str
    data: dict[str, object] = None  # type: ignore[assignment]
    receipt: str = None  # type: ignore[assignment]

    @field_validator("userId", mode="before")
    @classmethod
    def uuid_input(cls, value: object) -> object:
        return BaseProps.uuid_input(value)


class PaymentCreateProps(PaymentFields):
    createdAt: str
    updatedAt: str


class PaymentProps(PaymentCreateProps):
    id: UUID

    @field_validator("id", mode="before")
    @classmethod
    def uuid_id(cls, value: object) -> object:
        return BaseProps.uuid_input(value)


PaymentUpdateProps = partial(pick(PaymentProps, "data", "receipt"))
resource = Resource("Payment", "payments", PaymentProps)
_log = logging.getLogger(__name__)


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
            "titleKey": "payment.plan.free.title",
            "description": _label(
                i18n,
                "payment.plan.free.description",
                "Certain features are limited. Upgrade your plan to unlock premium features.",
            ),
            "descriptionKey": "payment.plan.free.description",
            "shortDescription": _label(
                i18n,
                "payment.plan.free.shortDescription",
                "Limited features and usage.",
            ),
            "shortDescriptionKey": "payment.plan.free.shortDescription",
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
                "titleKey": f"payment.plan.{alias}.title",
                "description": _label(
                    i18n,
                    "payment.plan.premium.description",
                    "Premium features and unlimited usage.",
                ),
                "descriptionKey": "payment.plan.premium.description",
                "capabilities": {"premium": True},
            }
            if alias == "yearly":
                plan["highlightedDescriptionKey"] = (
                    "payment.plan.yearly.highlightedDescription"
                )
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

    def register_local_plans(self, plans: Mapping[str, Plan]) -> None:
        """Merge plans declared by this resource, including their translation keys."""
        self._plans.update(deepcopy(dict(plans)))

    def register_plans(self, plans: Mapping[str, Plan]) -> None:
        for key, plan in plans.items():
            local: Plan = {
                "planKey": plan["planKey"],
                "platformKey": plan["platformKey"],
                "platformProductId": plan["platformProductId"],
                "alias": plan["alias"]
                if plan["alias"] in {"monthly", "yearly"}
                else "",
                "period": plan["period"] if plan["period"] in {"month", "year"} else "",
                "price": plan["price"],
                "title": plan["title"],
                "description": plan["description"],
                "capabilities": {
                    "premium": plan.get("capabilities", {}).get("premium") is True
                },
            }
            if "platformPriceIds" in plan:
                local["platformPriceIds"] = list(plan["platformPriceIds"])
            if "autoRenews" in plan:
                local["autoRenews"] = plan["autoRenews"]
            if plan.get("shortDescription"):
                local["shortDescription"] = plan["shortDescription"]
            if plan.get("highlightedDescription"):
                local["highlightedDescription"] = plan["highlightedDescription"]
            self._plans[key] = local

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
        super().__init__(
            f"Payment record already exists for {platform_key} transaction {transaction_id}"
        )
        self.platform_key = platform_key
        self.transaction_id = transaction_id


class PaymentRecords:
    """Store payment records without changing the owner of an existing transaction."""

    def __init__(self, store: DataStore, bonds: BondRegistry | None = None) -> None:
        self.database = store
        self._analytics = Analytics(bonds, optional=True) if bonds is not None else None
        self._logger = Logs(bonds) if bonds is not None else _log
        self._analytics_tasks = RequestAnalyticsTasks()

    async def drain(self) -> None:
        await self._analytics_tasks.drain()

    def _emit(self, name: str, record: PaymentRecord) -> None:
        if self._analytics is not None and self._analytics.has_provider():
            self._analytics_tasks.schedule(
                self._track(
                    name, record["userId"], record["platformKey"], record["productId"]
                )
            )

    def _log_error(
        self, message: str, error: Exception, *, debug: bool = False
    ) -> None:
        name = type(error).__name__
        try:
            log = self._logger.debug if debug else self._logger.error
            log(f"{message} ({name})")
        except Exception:  # noqa: BLE001 - logging never changes the storage result
            _log.log(
                logging.DEBUG if debug else logging.ERROR, "%s (%s)", message, name
            )

    async def _track(self, name: str, user: str, platform: str, product: str) -> None:
        if self._analytics is None:
            return
        try:
            await self._analytics.track(
                {
                    "name": name,
                    "userId": user,
                    "properties": {"platformKey": platform, "productId": product},
                }
            )
        except Exception as error:  # noqa: BLE001 - analytics never changes the storage result
            self._log_error("Payment record analytics failed", error, debug=True)

    async def store(self, record: PaymentRecord) -> None:
        generated = str(uuid4())
        now = datetime.now(UTC)
        data = record.get("data")
        if data is None or data is False or data == "" or data == 0:
            data = {}
        payload = {
            **record,
            "id": generated,
            "createdAt": now,
            "updatedAt": now,
            "data": data,
            "receipt": record.get("receipt"),
        }
        if getattr(self.database.database, "provider", None) == "sqlite":
            payload["data"] = json.dumps(data, separators=(",", ":"))
        try:
            stored = await self.database.create(
                "payments", payload, unique=("platformKey", "transactionId")
            )
        except Exception as error:
            self._log_error("Failed to store payment record", error)
            self._emit("payment.record_store_failed", record)
            raise
        if stored["id"] != generated:
            self._emit("payment.record_store_conflict", record)
            raise PaymentRecordConflictError(
                record["platformKey"], record["transactionId"]
            )
        self._emit("payment.record_stored", record)

    async def find_by_transaction(
        self, platform_key: str, transaction_id: str
    ) -> PaymentRecordOwner | None:
        try:
            row = await self.database.find_one(
                "payments", platformKey=platform_key, transactionId=transaction_id
            )
        except Exception as error:  # noqa: BLE001 - the service returns no record on lookup failure
            self._log_error("Failed to find payment by transaction", error)
            return None
        return {"userId": row["userId"]} if row else None

    async def find_by_customer_data(
        self, platform_key: str, key: str, value: str
    ) -> PaymentRecordOwner | None:
        data = '"data"'
        if getattr(self.database.database, "provider", None) == "sqlite":
            # A legacy SQLite row may contain a plain string in the JSON column.
            data = 'CASE WHEN json_valid("data") THEN "data" ELSE NULL END'
        try:
            result = await self.database.database.query(
                f'SELECT "userId" FROM "payments" WHERE "platformKey" = $1 AND ({data})->>CAST($2 AS text) = $3 ORDER BY "updatedAt" DESC LIMIT 1',
                (platform_key, key, value),
            )
        except Exception as error:  # noqa: BLE001 - the service returns no record on lookup failure
            self._log_error("Failed to find payment by customer data", error)
            return None
        return {"userId": result.rows[0]["userId"]} if result.rows else None

    async def find_by_user_id(
        self, user_id: str, platform_key: str
    ) -> StoredPayment | None:
        try:
            rows = await self.database.find_many(
                "payments",
                order_by="updatedAt",
                descending=True,
                limit=1,
                userId=user_id,
                platformKey=platform_key,
            )
        except Exception as error:  # noqa: BLE001 - the service returns no record on lookup failure
            self._log_error("Failed to find payment by user ID", error)
            return None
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
        try:
            await self.database.delete("payments", userId=user_id)
        except Exception as error:  # noqa: BLE001 - removal is a best-effort service operation
            self._log_error("Failed to delete payment records", error)
