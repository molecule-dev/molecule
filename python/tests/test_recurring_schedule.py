"""Compare recurrence results with the source TypeScript utility."""

import json
import os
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
            ({}, "2022-01-04", "2022-01-02", {}),
            ({}, "2022-01-01", "2022-01-06", {"maxOccurrences": 0}),
        ]
    ]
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
