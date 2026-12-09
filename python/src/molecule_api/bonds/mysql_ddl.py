"""Translate the PostgreSQL-shaped setup library for MySQL."""

import re

from molecule_api.bonds.sqlite import rewrite_sql_code, split_sql, sql_code_mask

_NAME = r'(?:(?:"[^\"]+")|(?:`[^`]+`)|[A-Za-z_][A-Za-z_0-9]*)'
_TABLE = re.compile(
    rf"\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+{_NAME}\s*\(", re.IGNORECASE
)
_INDEX = re.compile(
    rf"\bCREATE\s+(?P<unique>UNIQUE\s+)?INDEX\s+(?P<guard>IF\s+NOT\s+EXISTS\s+)?(?P<index>{_NAME})\s+ON\s+(?P<table>{_NAME})\s*(?:USING\s+\w+\s*)?\(",
    re.IGNORECASE,
)
_ADD_GUARD = re.compile(
    rf"^ALTER\s+TABLE\s+{_NAME}\s+ADD\s+COLUMN\s+(?P<guard>IF\s+NOT\s+EXISTS\s+){_NAME}",
    re.IGNORECASE,
)
_COLUMN = re.compile(
    rf"^\s*(?P<name>{_NAME})\s+(?P<type>\w+)(?:\s*\(\s*(?P<size>\d+)\s*\))?",
    re.IGNORECASE,
)
_ACTION = r"(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION|SET\s+DEFAULT))*"
_REFERENCE = re.compile(rf"\s+REFERENCES\s+{_NAME}\s*\([^)]*\){_ACTION}", re.IGNORECASE)
_TEXT = {"TINYTEXT", "TEXT", "MEDIUMTEXT", "LONGTEXT", "BLOB", "MEDIUMBLOB", "LONGBLOB"}


class UnsupportedMySqlSchema(ValueError):
    """The migration would change the semantics of an unsupported construct."""


def _without_comments(sql: str) -> str:
    # Keep quoted names while skipping unrelated text before a statement.
    return re.sub(
        r"^\s*(?:(?:--[^\n]*(?:\n|$)|/\*.*?\*/)\s*)*", "", sql, count=1, flags=re.DOTALL
    )


def _rewrite_types(code: str) -> str:
    for pattern, substitution in (
        (r"::\s*\w+(?:\[\])?", ""),
        (r"\bUUID\b(?!\s*\()", "CHAR(36)"),
        (r"\bgen_random_uuid\(\)", "(UUID())"),
        (r"\bTIMESTAMPTZ\b", "DATETIME(6)"),
        (r"\bJSONB\b", "JSON"),
        (r"\bDEFAULT\s+(CURRENT_DATE|CURRENT_TIME)\b", r"DEFAULT (\1)"),
    ):
        code = re.sub(pattern, substitution, code, flags=re.IGNORECASE)
    return code


def names(index: re.Match[str]) -> tuple[str, str]:
    return index["table"].strip('"`'), index["index"].strip('"`')


def index_statement(sql: str) -> re.Match[str] | None:
    return _INDEX.match(sql)


def guarded_column_statement(sql: str) -> str | None:
    guard = _ADD_GUARD.match(sql)
    if guard is None:
        return None
    return sql[: guard.start("guard")] + sql[guard.end("guard") :]


def _table_definition(statement: str) -> str:
    match = _TABLE.match(statement)
    if not match:
        return statement
    closing = sql_code_mask(statement).rfind(")")
    if closing < match.end():
        return statement
    constraints = []
    columns = []
    for part in split_sql(statement[match.end() : closing], ","):
        column = _COLUMN.match(part)
        if not column or column["name"].upper() in {
            "PRIMARY",
            "UNIQUE",
            "FOREIGN",
            "CONSTRAINT",
            "CHECK",
            "KEY",
            "INDEX",
        }:
            columns.append(part)
            continue
        definition = part
        code = sql_code_mask(part)
        if (
            reference_at := re.search(r"\bREFERENCES\b", code, flags=re.IGNORECASE)
        ) and (reference := _REFERENCE.match(part, reference_at.start() - 1)):
            constraints.append(f"FOREIGN KEY ({column['name']}) {reference[0].strip()}")
            definition = part[: reference.start()] + part[reference.end() :]
        kind = column["type"].upper()
        if kind in {"DATETIME", "TIMESTAMP"} and (precision := column["size"]):
            definition = rewrite_sql_code(
                definition,
                lambda code: re.sub(
                    r"\bDEFAULT\s+(?:CURRENT_TIMESTAMP|NOW)(?:\s*\(\s*\d*\s*\))?(?![\w(])",
                    f"DEFAULT CURRENT_TIMESTAMP({precision})",
                    code,
                    flags=re.IGNORECASE,
                ),
            )
        if kind in _TEXT | {"JSON"}:
            definition = re.sub(
                r"(\bDEFAULT\s+)('(?:[^']|'')*')",
                r"\1(\2)",
                definition,
                count=1,
                flags=re.IGNORECASE,
            )
        if (kind in _TEXT or int(column["size"] or 0) > 767) and (
            unique := re.search(
                r"\s+UNIQUE\b", sql_code_mask(definition), flags=re.IGNORECASE
            )
        ):
            definition = definition[: unique.start()] + definition[unique.end() :]
            constraints.append(f"UNIQUE ({column['name']}(191))")
        columns.append(definition)
    return (
        statement[: match.end()]
        + ",".join((*columns, *("\n  " + value for value in constraints)))
        + statement[closing:]
    )


def translate_ddl(source: str) -> list[str]:
    statements = []
    for raw in split_sql(source):
        statement = _without_comments(raw)
        if not statement.strip():
            continue
        if re.search(
            r"\bON\s+(?:DELETE|UPDATE)\s+SET\s+DEFAULT\b",
            sql_code_mask(statement),
            flags=re.IGNORECASE,
        ):
            raise UnsupportedMySqlSchema(
                "MySQL does not support SET DEFAULT foreign-key actions"
            )
        if re.match(
            r"^(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\b",
            statement,
            flags=re.IGNORECASE,
        ):
            raise UnsupportedMySqlSchema(
                "MySQL DDL cannot use transactional migration wrappers"
            )
        statement = rewrite_sql_code(statement, _rewrite_types)
        if index := _INDEX.match(statement):
            predicate = re.search(
                r"\bWHERE\b",
                sql_code_mask(statement)[index.end() :],
                flags=re.IGNORECASE,
            )
            if predicate:
                if index["unique"]:
                    raise UnsupportedMySqlSchema(
                        "MySQL does not support unique partial indexes"
                    )
                statement = statement[: index.end() + predicate.start()].rstrip()
            table, name = names(index)
            statement = (
                f'CREATE {"UNIQUE " if index["unique"] else ""}INDEX "{name}" ON "{table}" ('
                + statement[index.end() :]
            )
        statements.append(_table_definition(statement))
    return statements


def configure_index(sql: str, types: dict[str, tuple[str, int]]) -> str | None:
    index = _INDEX.match(sql)
    if not index:
        return sql
    end = sql_code_mask(sql).rfind(")")
    columns = []
    for item in split_sql(sql[index.end() : end], ","):
        match = re.match(
            rf"\s*(?P<name>{_NAME})(?P<tail>\s*(?:ASC|DESC)?\s*)$",
            item,
            flags=re.IGNORECASE,
        )
        if not match:
            if index["unique"]:
                raise UnsupportedMySqlSchema(
                    "MySQL cannot translate this unique expression index"
                )
            return None
        name = match["name"].strip('"`')
        kind, length = types.get(name, ("", 0))
        if kind.upper() == "JSON":
            if index["unique"]:
                raise UnsupportedMySqlSchema(
                    "MySQL cannot translate a unique JSON index"
                )
            return None
        prefix = "(191)" if kind.upper() in _TEXT or length > 767 else ""
        columns.append(f"{match['name']}{prefix}{match['tail']}".strip())
    return sql[: index.end()] + ", ".join(columns) + sql[end:]
