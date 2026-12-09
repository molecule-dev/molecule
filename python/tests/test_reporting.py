"""Reporting provider behavior using the live SQLite and PostgreSQL bonds."""

import asyncio
import json
import os
from datetime import UTC, datetime
from math import isnan
from pathlib import Path
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.database_reporting import (
    DatabaseReporting,
    ReportDelivery,
    cron_matches,
)
from molecule_api.bonds.reporting_queries import build_filter_clause
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.database import QueryResult
from molecule_api.reporting import (
    AggregateQuery,
    Reporting,
    TimeSeriesQuery,
)


async def test_reporting_export_formats_and_cron_match_original(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_NOTIFICATION_JS_DIR")
    if not fixture:
        pytest.skip("The pinned database bond fixture is required")
    now = datetime(2026, 12, 6, 9, 15, tzinfo=UTC)
    fields = ["*", "0-30/5", "1,5,7", "5/10", "1-12/3"]
    expressions = ["15 9 15 12 7", "0 9 * 12 7", "5/10 9 * * *", "15 9 * 11 7"]
    rows = [
        {
            "label": "=literal",
            "amount": 30,
            "note": 'õ and "<&>"',
            "context": {"id": 1},
        },
        {"label": 'a\rb,"c"', "amount": -7, "note": None, "context": [True, None, "é"]},
    ]
    series_rows = [
        {"date": "2026-12-06T09:00:00.000Z", "orders": "4", "invalid": "no number"}
    ]
    aggregate = {
        "table": "report_items",
        "measures": [{"field": "amount", "function": "sum"}],
    }
    series = {
        "table": "report_items",
        "dateField": "date",
        "interval": "hour",
        "measures": [{"field": "*", "function": "count"}],
    }
    original = await run_original_provider(
        "bonds/reporting/database",
        """
        const {setPool} = await import('@molecule/api-database');
        setPool({query(sql) {
          if (sql.includes('date_trunc')) return {rows:data.seriesRows};
          if (/AS "?total"?/i.test(sql)) return {rows:[{total:'2'}]};
          return {rows:data.rows};
        }});
        const report = provider.createProvider();
        const now = new Date(data.now);
        const exports = {};
        for (const format of ['csv','xlsx','json'])
          exports[format] = (await report.export(data.aggregate,format)).toString();
        console.log(JSON.stringify({
          exports, aggregate: await report.aggregate(data.aggregate),
          seriesExport:(await report.export(data.series,'json')).toString(),
          fields:data.fields.map(f => [...provider.parseCronField(f,0,59)].sort((a,b)=>a-b)),
          matches:data.expressions.map(r => provider.cronMatches(r,now)),
          due:provider.isScheduleDue({schedule:'15 9 * * *',lastRunAt:data.now},now),
        }));
        """,
        {
            "now": now.isoformat(),
            "fields": fields,
            "expressions": expressions,
            "rows": rows,
            "seriesRows": series_rows,
            "aggregate": aggregate,
            "series": series,
        },
        fixtures=(fixture,),
    )
    from molecule_api.bonds.database_reporting import is_schedule_due, parse_cron_field

    class Pool:
        async def query(self, sql, _):
            if "date_trunc" in sql:
                return QueryResult(series_rows, len(series_rows))
            if "AS total" in sql or 'AS "total"' in sql:
                return QueryResult([{"total": "2"}], 1)
            return QueryResult(rows, len(rows))

    report = DatabaseReporting(Pool())
    assert {
        "exports": {
            format_: (await report.export(aggregate, format_)).decode()
            for format_ in ("csv", "xlsx", "json")
        },
        "aggregate": await report.aggregate(aggregate),
        "seriesExport": (await report.export(series, "json")).decode(),
        "fields": [sorted(parse_cron_field(field, 0, 59)) for field in fields],
        "matches": [cron_matches(expression, now) for expression in expressions],
        "due": is_schedule_due(
            {"schedule": "15 9 * * *", "lastRunAt": now.isoformat()}, now
        ),
    } == original
    assert isnan((await report.time_series(series))["points"][0]["values"]["invalid"])
    with pytest.raises(ValueError, match="Invalid cron field"):
        cron_matches("0 invalid * * *", now)


def test_reporting_cron_and_parameter_order():
    now = datetime(2026, 12, 6, 9, 15, tzinfo=UTC)
    assert cron_matches("15 9 15 12 7", now)
    assert not cron_matches("0 9 * 12 7", now)
    assert cron_matches("5/10 9 * * *", now)
    assert build_filter_clause(
        [
            {"field": "status", "operator": "in", "value": ["new", "paid"]},
            {"field": "amount", "operator": "between", "value": [1, 10]},
        ],
        3,
    ) == (
        '"status" IN ($3, $4) AND "amount" BETWEEN $5 AND $6',
        ("new", "paid", 1, 10),
        7,
    )
    with pytest.raises(ValueError, match="two bounds"):
        build_filter_clause([{"field": "amount", "operator": "between", "value": [1]}])


@pytest.mark.parametrize("name", ["sqlite", "postgresql"])
async def test_live_reporting_queries_exports_and_schedule_retries(
    name: str, tmp_path: Path
):
    reporting = Reporting(BondRegistry())
    assert not reporting.has_provider()
    with pytest.raises(LookupError, match="No provider bonded"):
        reporting.get_provider()
    if name == "sqlite":
        database = SQLitePool(str(tmp_path / "reporting.sqlite"))
    else:
        from molecule_api.bonds.postgresql import PostgreSQLPool

        url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
        if not url:
            pytest.skip("A live PostgreSQL service is required")
        database = PostgreSQLPool(url, max_size=3)
    table = f"report_demo_{uuid4().hex}"
    prefix = f"{table}_"
    provider = DatabaseReporting(database, table_prefix=prefix, max_rows=1)
    other_runner = DatabaseReporting(database, table_prefix=prefix)
    reporting.set_provider(provider)
    assert reporting.has_provider() and reporting.get_provider() is provider
    await database.open()
    try:
        timestamp = "TEXT" if name == "sqlite" else "TIMESTAMPTZ"
        await database.query(
            f'CREATE TABLE "{table}" (label TEXT, amount INTEGER, happened {timestamp})'
        )
        for label, amount, day in [
            ("=safe text", 10, 5),
            ("=safe text", 20, 5),
            ("paid", 5, 6),
        ]:
            when = datetime(2026, 12, day, 9, tzinfo=UTC)
            await database.query(
                f'INSERT INTO "{table}" VALUES ($1, $2, $3)',
                (label, amount, when.isoformat() if name == "sqlite" else when),
            )
        aggregate: AggregateQuery = {
            "table": table,
            "dimensions": ["label"],
            "measures": [{"field": "amount", "function": "sum", "alias": "amount"}],
            "filters": [{"field": "amount", "operator": "gte", "value": 5}],
            "having": [{"field": "amount", "operator": "gte", "value": 5}],
            "orderBy": [{"field": "amount", "direction": "desc"}],
        }
        result = await reporting.aggregate(aggregate)
        assert result == {"rows": [{"label": "=safe text", "amount": 30}], "total": 2}
        assert (
            await reporting.export_report(aggregate, "csv")
            == b"label,amount\n'=safe text,30"
        )
        assert b'<Data ss:Type="Number">30</Data>' in await reporting.export_report(
            aggregate, "xlsx"
        )
        assert (
            json.loads(await reporting.export_report(aggregate, "json"))
            == result["rows"]
        )
        series: TimeSeriesQuery = {
            "table": table,
            "dateField": "happened",
            "interval": "day",
            "measures": [{"field": "*", "function": "count", "alias": "orders"}],
            "startDate": "2026-12-06T00:00:00Z",
        }
        assert await reporting.time_series(series) == {
            "points": [{"date": "2026-12-06T00:00:00.000Z", "values": {"orders": 1}}],
            "interval": "day",
        }
        schedule_id = await reporting.schedule_report(
            {
                "name": "Daily report",
                "query": series,
                "format": "json",
                "schedule": "15 9 * * *",
                "recipients": ["report@example.test"],
            }
        )
        now = datetime(2026, 12, 6, 9, 15, tzinfo=UTC)

        async def reject(delivery: ReportDelivery) -> None:
            raise RuntimeError("fixture transport refused delivery")

        failed = await provider.run_due_reports(reject, now=now)
        assert failed["failed"] == [
            {"id": schedule_id, "error": "fixture transport refused delivery"}
        ]
        assert (await provider.list_schedules())[0]["lastRunAt"] is None
        deliveries: list[ReportDelivery] = []

        async def accept(delivery: ReportDelivery) -> None:
            deliveries.append(delivery)

        concurrent = await asyncio.gather(
            provider.run_due_reports(accept, now=now),
            other_runner.run_due_reports(accept, now=now),
        )
        assert sum(len(run["delivered"]) for run in concurrent) == 1
        assert sum(len(run["skipped"]) for run in concurrent) == 1
        assert deliveries[0]["recipients"] == ["report@example.test"]
        assert json.loads(deliveries[0]["data"])[0]["orders"] == 1
        assert (await other_runner.list_schedules())[0][
            "lastRunAt"
        ] == "2026-12-06T09:15:00.000Z"
        await reporting.cancel_schedule(schedule_id)
        assert await provider.list_schedules() == []
    finally:
        await database.query(f'DROP TABLE IF EXISTS "{prefix}schedules"')
        await database.query(f'DROP TABLE IF EXISTS "{table}"')
        await database.close()
