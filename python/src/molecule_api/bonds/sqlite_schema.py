"""Apply missing columns declared by the SQLite migration that owns a table."""

import logging
import re
import sqlite3
from pathlib import Path

from molecule_api.bonds.sqlite import split_sql, translate_ddl
from molecule_api.database import Database
from molecule_api.sql_script import sql_code_mask, strip_sql_comments

type TableColumns = list[tuple[str, list[tuple[str, str]]]]

_LOG = logging.getLogger(__name__)
_IDENTIFIER = r'(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|[A-Za-z_][A-Za-z_0-9]*)'
_CREATE = re.compile(
    rf"CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+({_IDENTIFIER})\s*\(", re.IGNORECASE
)
_COLUMN = re.compile(_IDENTIFIER)
_CONSTRAINT = re.compile(
    r"(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b", re.IGNORECASE
)
_NOT_NULL = re.compile(r"\bNOT\s+NULL\b", re.IGNORECASE)
_DEFAULT = re.compile(r"\bDEFAULT\b", re.IGNORECASE)


def _identifier(value: str) -> str:
    if value.startswith(('"', "`")):
        return value[1:-1].replace(value[0] * 2, value[0])
    return value


def _column_definitions(statement: str, start: int) -> list[tuple[str, str]]:
    part = statement[start:]
    depth = 1
    for end, char in enumerate(sql_code_mask(part)):
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                part = part[:end]
                break
    else:
        return []
    definitions = []
    for value in split_sql(part, ","):
        definition = value.strip()
        if (column := _COLUMN.match(definition)) and not _CONSTRAINT.match(definition):
            definitions.append((_identifier(column[0]), definition))
    return definitions


def owned_columns(path: Path, source: str, owners: dict[str, Path]) -> TableColumns:
    """Read column definitions from the earliest migration that creates each table."""
    tables = []
    for fragment in split_sql(strip_sql_comments(translate_ddl(source))):
        statement = fragment.lstrip()
        if create := _CREATE.match(statement):
            table = _identifier(create[1])
            if owners.setdefault(table.lower(), path) == path:
                tables.append((table, _column_definitions(statement, create.end())))
    return tables


async def reconcile_columns(
    database: Database, file: str, tables: TableColumns
) -> None:
    """Add usable missing columns without replaying data changes from the file."""
    for table, desired in tables:
        existing = await database.query(
            "SELECT name FROM pragma_table_info($1)", (table,)
        )
        if not existing.rows:
            continue
        names = {str(row["name"]).lower() for row in existing.rows}
        target = table.replace('"', '""')
        for name, definition in desired:
            if name.lower() in names:
                continue
            code = sql_code_mask(definition)
            if _NOT_NULL.search(code) and not _DEFAULT.search(code):
                _LOG.warning(
                    "Migration %s declares %s.%s without a default. The column was not added.",
                    file,
                    table,
                    name,
                )
                continue
            try:
                await database.query(f'ALTER TABLE "{target}" ADD COLUMN {definition}')
            except sqlite3.Error as error:
                _LOG.warning(
                    "Migration %s could not add %s.%s (%s).",
                    file,
                    table,
                    name,
                    type(error).__name__,
                )
