"""Compare recurrence results with the source TypeScript utility."""

import json
import os
import random
import subprocess
from pathlib import Path

import pytest
from molecule_api.recurring_schedule import (
    expand_occurrences,
    next_occurrence,
    validate_rule,
)

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "packages/api/utilities/recurring-schedule/src/engine.ts"
MINIMAL_RULE = {"frequency": "DAILY", "startDate": "2022-01-01T22:17:45.1234-05:00"}


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"frequency": "HOURLY"}, "Invalid frequency"),
        ({"startDate": "yesterday"}, "Invalid startDate"),
        ({"until": "tomorrow"}, "Invalid until"),
        ({"interval": 0}, "interval must be a positive integer"),
        ({"count": -2}, "count must be a positive integer"),
        ({"byDay": ["TU", "TU"]}, "Duplicate byDay"),
        ({"byDay": ["FR", "XX"]}, "Invalid byDay"),
        ({"byMonthDay": [1, 0]}, "Invalid byMonthDay"),
        ({"byMonthDay": [-1, -1]}, "Duplicate byMonthDay"),
        ({"byMonth": [13]}, "Invalid byMonth"),
        ({"byMonth": [12, 12]}, "Duplicate byMonth"),
    ],
)
def test_invalid_rules(changes, message):
    with pytest.raises(ValueError, match=message):
        validate_rule({**MINIMAL_RULE, **changes})


def test_recurrences_match_typescript():
    cases = [
        {
            "rule": {**MINIMAL_RULE, **changes},
            "window": {"start": start, "end": end},
            "options": options,
        }
        for changes, start, end, options in [
            ({}, "2026-03-08", "2026-03-15", {"maxOccurrences": 3}),
            ({"startDate": "2026-02"}, "2026-02", "2026-03", {"maxOccurrences": 3}),
            (
                {
                    "startDate": "2024-02-30T24:00:00.000Z",
                    "interval": 2.0,
                    "count": 4.0,
                },
                "2024-02-30",
                "2024-03",
                {},
            ),
            (
                {"startDate": "2024-02-29T24:00-05:00", "until": "2024-03-31T24:00Z"},
                "2024",
                "2024-04",
                {"maxOccurrences": 3},
            ),
            ({"count": 10, "interval": 3}, "2022-01-06", "2022-02-01", {}),
            ({"until": "2022-01-04T03:17:45.123Z"}, "2022-01-02", "2022-01-08", {}),
            ({"frequency": "WEEKLY"}, "2022-01-01", "2022-03-01", {}),
            (
                {"frequency": "WEEKLY", "byDay": ["SU", "MO", "FR"], "interval": 2},
                "2022-01-01",
                "2022-03-01",
                {},
            ),
            (
                {
                    "frequency": "MONTHLY",
                    "startDate": "2024-01-31T12:00:00Z",
                    "count": 8,
                },
                "2024-02-01",
                "2025-01-01",
                {},
            ),
            (
                {
                    "frequency": "MONTHLY",
                    "byMonthDay": [-1, 1, 31],
                    "byDay": ["MO", "TU", "SU"],
                },
                "2022-01-01",
                "2025-01-01",
                {},
            ),
            (
                {"frequency": "YEARLY", "byMonth": [10, 4], "byMonthDay": [15]},
                "2022-01-01",
                "2026-01-01",
                {},
            ),
            (
                {"frequency": "YEARLY", "byMonth": [1.0, 4.0], "byMonthDay": [-1.0]},
                "2022-01-01",
                "2024-01-01",
                {},
            ),
            (
                {"frequency": "YEARLY", "startDate": "2020-02-29", "interval": 2},
                "2022-01-01",
                "2032-03-01",
                {},
            ),
            (
                {"startDate": "9999-12-31T18:42:01.512-0500", "count": 4},
                "9999-12-30",
                "+010000-01-05",
                {},
            ),
            (
                {
                    "frequency": "WEEKLY",
                    "startDate": "+010000-01-01T12:00:00Z",
                    "byDay": ["MO", "SA"],
                },
                "+010000-01-01",
                "+010000-01-15",
                {},
            ),
            (
                {
                    "frequency": "MONTHLY",
                    "startDate": "-000001-12-01",
                    "byMonthDay": [-1],
                },
                "-000001-12-01",
                "+001901-03-01",
                {"maxOccurrences": 4},
            ),
            (
                {"startDate": "0000-02-29T08:15:00Z", "count": 3},
                "1900-02-28",
                "1900-03-05",
                {},
            ),
            (
                {
                    "frequency": "YEARLY",
                    "startDate": "+010400-02-29",
                    "byMonthDay": [-1],
                },
                "+010400-02-01",
                "+010403-04-01",
                {},
            ),
            (
                {"startDate": "+275760-09-11"},
                "+275760-09-12",
                "+275760-09-13",
                {},
            ),
            ({}, "2022-01-04", "2022-01-02", {}),
            ({}, "2022-01-01", "2022-01-06", {"maxOccurrences": 0}),
        ]
    ]
    randomizer = random.Random(2311)
    for year in (
        "-050000",
        "-000001",
        "0000",
        "0099",
        "2024",
        "9999",
        "+010000",
        "+275760",
    ):
        for frequency in ("DAILY", "WEEKLY", "MONTHLY", "YEARLY"):
            for index in range(6):
                month = 8 if year == "+275760" else randomizer.randrange(2, 8)
                start = f"{year}-{month:02d}-17T13:33:21.274-0230"
                rule = {
                    "frequency": frequency,
                    "startDate": start,
                    "interval": randomizer.randrange(1, 4),
                    "count": randomizer.randrange(2, 12),
                }
                if frequency != "DAILY" and index % 2:
                    rule["byDay"] = randomizer.sample(
                        ["MO", "TU", "WE", "TH", "FR", "SA", "SU"], 4
                    )
                if frequency in ("MONTHLY", "YEARLY") and index % 3:
                    rule["byMonthDay"] = randomizer.sample([1, 17, 29, -1, -2], 3)
                if frequency == "YEARLY" and index % 2 == 0:
                    rule["byMonth"] = randomizer.sample([1, 3, 6, 10, 12], 3)
                cases.append(
                    {
                        "rule": rule,
                        "window": {"start": start, "end": "+275760-09-13"},
                        "options": {"maxOccurrences": 3},
                    }
                )
    run = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            f"""
            import {{readFileSync}} from 'node:fs';
            import {{expandOccurrences, nextOccurrence}} from './{SOURCE}';
            const cases = JSON.parse(readFileSync(0, 'utf8'));
            console.log(JSON.stringify(cases.map(({{rule, window, options}}) => [
                nextOccurrence(rule, window.start, options),
                expandOccurrences(rule, window, options),
            ])));
            """,
        ],
        cwd=ROOT,
        input=json.dumps(cases),
        capture_output=True,
        text=True,
        check=True,
        env={**os.environ, "TZ": "UTC"},
    )
    expected = json.loads(run.stdout)
    for case, (first, occurrences) in zip(cases, expected, strict=True):
        assert (
            next_occurrence(case["rule"], case["window"]["start"], case["options"])
            == first
        )
        assert (
            expand_occurrences(case["rule"], case["window"], case["options"])
            == occurrences
        )


def test_invalid_window():
    with pytest.raises(ValueError, match="valid ISO date strings"):
        expand_occurrences(MINIMAL_RULE, {"start": "yesterday", "end": "2026-04-01"})


@pytest.mark.parametrize(
    "start", ["+275760-09-13T00:00:00.001Z", "-271821-04-19", "-000000-01-01T12:00:00Z"]
)
def test_dates_outside_ecmascript_range_are_rejected(start):
    with pytest.raises(ValueError, match="Invalid startDate"):
        validate_rule({**MINIMAL_RULE, "startDate": start})
