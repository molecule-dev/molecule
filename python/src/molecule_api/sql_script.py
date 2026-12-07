"""Lex SQL scripts without interpreting quoted values or comments."""

import re
from collections.abc import Callable

_PROTECTED = re.compile(
    r"(?<![\w$])[Ee]'(?:\\[\s\S]|''|[^'\\])*(?:'|$)"
    r"|'(?:''|[^'])*(?:'|$)|\"(?:\"\"|[^\"])*(?:\"|$)|`(?:``|[^`])*(?:`|$)"
    r"|\[[^\]]+\]|--[^\r\n]*|/\*(?:[\s\S]*?\*/|[\s\S]*$)"
    r"|(?<![\w$])(?P<tag>\$(?:[^\W\d]\w*)?\$)(?:[\s\S]*?(?P=tag)|[\s\S]*$)"
)

_OUTER_BEGIN = re.compile(
    r"(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+(?:TRANSACTION|WORK))?|START\s+TRANSACTION)",
    re.IGNORECASE,
)
_OUTER_END = re.compile(r"(?:COMMIT|END)(?:\s+(?:TRANSACTION|WORK))?", re.IGNORECASE)
_TRANSACTION_COMMAND = re.compile(
    r"^(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ABORT|ROLLBACK(?!\s+(?:(?:WORK|TRANSACTION)\s+)?TO\b)|"
    r"PREPARE\s+TRANSACTION)\b",
    re.IGNORECASE,
)
_TRIGGER = re.compile(r"^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\b", re.IGNORECASE)
_ATOMIC_ROUTINE = re.compile(
    r"^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b[\s\S]*\bBEGIN\s+ATOMIC\b",
    re.IGNORECASE,
)


def rewrite_sql_code(sql: str, rewrite: Callable[[str], str]) -> str:
    """Rewrite executable spans while preserving comments and quoted values."""
    parts = []
    start = 0
    for protected in _PROTECTED.finditer(sql):
        parts.extend((rewrite(sql[start : protected.start()]), protected[0]))
        start = protected.end()
    parts.append(rewrite(sql[start:]))
    return "".join(parts)


def sql_code_mask(sql: str) -> str:
    """Keep SQL code positions and blank out quoted values, names, and comments."""
    return _PROTECTED.sub(lambda match: " " * len(match[0]), sql)


def strip_sql_comments(sql: str) -> str:
    """Blank comments while retaining the offsets and contents of quoted SQL."""
    return _PROTECTED.sub(
        lambda match: (
            " " * len(match[0]) if match[0].startswith(("--", "/*")) else match[0]
        ),
        sql,
    )


def migration_body(sql: str) -> str:
    """Remove one outer transaction pair so the pool can commit data and history together."""
    body_start = 0
    body_end = len(sql)
    saw_statement = False
    closed = False
    in_program = False
    for match in re.finditer(r"[^;]+;?", sql_code_mask(sql)):
        command = match[0].removesuffix(";").strip()
        if not command:
            continue
        if closed:
            raise ValueError(
                "The migration transaction must end after its last SQL statement."
            )
        if in_program:
            if command.upper() == "END":
                in_program = False
        elif _TRIGGER.match(command) or _ATOMIC_ROUTINE.match(command):
            in_program = True
        elif _TRANSACTION_COMMAND.match(command):
            if not saw_statement and _OUTER_BEGIN.fullmatch(command):
                body_start = match.end()
            elif body_start and _OUTER_END.fullmatch(command):
                body_end = match.start()
                closed = True
            else:
                raise ValueError(
                    "A migration can use only one outer BEGIN and COMMIT pair."
                )
        saw_statement = True
    if body_start and not closed:
        raise ValueError("The migration is missing its final COMMIT.")
    return sql[body_start:body_end]
