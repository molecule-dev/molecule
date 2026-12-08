"""Check app-scoped import and export with both SQL providers and TypeScript fixtures."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.csv_format import format_csv, format_excel, parse_csv
from molecule_api.bonds.csv_import_export import CsvImportExport
from molecule_api.import_export import ImportExport, ImportOptions
from molecule_api.server import create_app


def test_csv_format_matches_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/import-export/csv/src/csv.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript formats are required")
    rows = [
        {"note": 'Tallinn; "õ"\r\n<&>', "qty": -3, "flag": True},
        {"note": "=1+1", "qty": "-2.5", "flag": False},
        {"note": "a\rb", "qty": 3.5, "flag": None},
    ]
    columns = ["flag", "qty", "note"]
    samples = [
        '\ufefflabel;note\r\n\r\n"Tartu";"row one\r\nrow two"\r\n;\r\nTallinn\r\n',
        'label;note\n"A";un"usual"\n"B";"open quote',
        'label;note\n"A";"' + ('õ' * 150_000) + '"',
    ]
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { formatCSV, formatExcel, parseCSV } = await import(process.argv[1]);
const { rows, columns, samples } = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify([
  formatCSV(rows, columns, ';'), formatExcel(rows, columns), formatExcel([]),
  samples.map(sample => parseCSV(sample, ';')),
]));
""",
            source.as_uri(),
        ],
        input=json.dumps({"rows": rows, "columns": columns, "samples": samples}),
        text=True,
        capture_output=True,
        timeout=10,
        check=True,
    )
    assert [
        format_csv(rows, columns, ";"),
        format_excel(rows, columns),
        format_excel([]),
        [parse_csv(sample, ";") for sample in samples],
    ] == json.loads(result.stdout)
    assert "'=1+1" in format_csv(rows)


async def test_csv_rejects_oversized_input_before_any_database_writes(resource_database):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    imports = ImportExport(bonds)
    imports.set_provider(CsvImportExport(max_import_bytes=32, max_import_rows=2))
    app = create_app(bonds)
    produced = []
    closed = []

    async def chunks():
        try:
            for chunk in (b"id,label\n", b"a," + b"x" * 32, b"b,never consumed\n"):
                produced.append(len(chunk))
                yield chunk
        finally:
            closed.append(True)

    async with app.router.lifespan_context(app):
        await resource_database.query('CREATE TABLE "imports" ("id" TEXT PRIMARY KEY, "label" TEXT)')
        with pytest.raises(ValueError, match="larger than 32 bytes"):
            await imports.import_csv("imports", chunks())
        assert len(produced) == 2 and closed == [True]
        with pytest.raises(ValueError, match="more than 2 rows"):
            await imports.import_csv("imports", b"id,label\na,one\nb,two\nc,three\n")
        assert await imports.export_json("imports") == []
        result = await imports.import_csv("imports", "\ufeffid,label\na,õ\nb,é\n".encode())
        assert result["importedRows"] == 2


async def test_import_export_registry_and_database_support(resource_database):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    imports = ImportExport(bonds)
    assert not imports.has_provider()
    with pytest.raises(LookupError):
        await imports.import_json("entries", [])
    provider = CsvImportExport(max_export_rows=3)
    imports.set_provider(provider)
    app = create_app(bonds)
    progress = []

    async def chunks():
        payload = "source,label\r\nfirst,\"õ, 'é'\"\r\nfirst,duplicate\r\nskip,filtered\r\n".encode()
        for byte in payload:
            yield bytes([byte])

    async with app.router.lifespan_context(app):
        await resource_database.query(
            'CREATE TABLE "entries" ("id" TEXT PRIMARY KEY, "label" TEXT NOT NULL, '
            '"score" INTEGER DEFAULT 0, "category" TEXT)'
        )
        assert imports.get_provider() is provider
        assert await imports.get_job_status("missing") == {
            "jobId": "missing",
            "status": "pending",
        }
        result = await imports.import_csv(
            "entries",
            chunks(),
            ImportOptions(
                mapping={"source": "id"},
                batch_size=2,
                skip_duplicates=True,
                validate_row=lambda row: row["id"] != "skip",
                on_progress=progress.append,
            ),
        )
        assert (
            result["totalRows"],
            result["importedRows"],
            result["skippedRows"],
            result["errors"],
        ) == (3, 1, 2, [])
        assert [event["percentage"] for event in progress] == [67, 100]
        status = await imports.get_job_status(result["jobId"])
        assert status["status"] == "completed"
        assert status["result"] == result
        status["result"]["importedRows"] = 0
        assert (await imports.get_job_status(result["jobId"]))["result"][
            "importedRows"
        ] == 1

        result = await imports.import_json(
            "entries",
            [
                {"id": "second", "label": "oats", "score": 12, "category": "food"},
                {"id": "third", "label": "dried oats", "score": 14, "category": "dry"},
                {"id": "fourth", "label": "flour", "score": 13, "category": "food"},
                {"id": "invalid", "label": None},
            ],
        )
        assert (result["importedRows"], result["skippedRows"]) == (3, 1)
        assert result["errors"][0]["row"] == 4
        assert result["errors"][0]["message"] in {
            "IntegrityError",
            "NotNullViolationError",
        }

        assert await imports.export_json(
            "entries",
            {
                "columns": ["id", "label"],
                "filters": [
                    {"field": "category", "operator": "eq", "value": None},
                ],
            },
        ) == [{"id": "first", "label": "õ, 'é'"}]
        assert await imports.export_json(
            "entries",
            {
                "columns": ["id", "score"],
                "filters": [
                    {"field": "score", "operator": "between", "value": [11, 14]},
                    {"field": "id", "operator": "notIn", "value": ["fourth"]},
                    {"field": "label", "operator": "like", "value": "%oats"},
                ],
                "orderBy": [{"field": "score", "direction": "desc"}],
                "limit": 1,
            },
        ) == [{"id": "third", "score": 14}]
        assert (
            await imports.export_csv(
                "entries",
                {
                    "columns": ["label", "score"],
                    "filters": [
                        {"field": "category", "operator": "in", "value": ["dry"]},
                        {"field": "score", "operator": "gt", "value": 1},
                    ],
                },
            )
            == b"label,score\ndried oats,14"
        )
        assert (
            b'<Data ss:Type="String">dried oats</Data>'
            in await imports.export_excel(
                "entries",
                {
                    "filters": [
                        {"field": "id", "operator": "eq", "value": "third"},
                    ]
                },
            )
        )
        assert (
            await imports.export_csv(
                "entries", {"filters": [{"field": "id", "operator": "in", "value": []}]}
            )
            == b""
        )
        assert len(await imports.export_json("entries", {"limit": 100})) == 3
        with pytest.raises(ValueError):
            await imports.export_json("invalid table")
