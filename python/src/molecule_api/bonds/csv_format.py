"""CSV and SpreadsheetML formatting for imported and exported records."""

import csv
import re
from collections.abc import Mapping, Sequence
from io import StringIO
from xml.sax.saxutils import escape

_NUMERIC_STRING = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
_EXCEL_HEADER = (
    '<?xml version="1.0"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
    '<Worksheet ss:Name="Sheet1">',
    "<Table>",
)


def validate_delimiter(delimiter: str) -> str:
    if len(delimiter) != 1 or delimiter in {'"', "\r", "\n", "\0"}:
        raise ValueError("The CSV delimiter must be one non-quote character")
    return delimiter


def parse_csv(text: str, delimiter: str = ",") -> list[dict[str, str]]:
    reader = csv.reader(
        StringIO(text.removeprefix("\ufeff"), newline=""),
        delimiter=validate_delimiter(delimiter),
    )
    rows = (row for row in reader if any(row))
    headers = next(rows, ())
    return [
        {
            name: row[index] if index < len(row) else ""
            for index, name in enumerate(headers)
        }
        for row in rows
    ]


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, Mapping):
        return "[object Object]"
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return ",".join(map(_text, value))
    return str(value)


def _field(value: object, delimiter: str) -> str:
    text = _text(value)
    number = (
        type(value) in (int, float)
        or isinstance(value, str)
        and _NUMERIC_STRING.fullmatch(text)
    )
    if not number and text.startswith(("=", "+", "-", "@", "\t", "\r")):
        text = "'" + text
    if any(character in text for character in (delimiter, '"', "\n", "\r")):
        return '"' + text.replace('"', '""') + '"'
    return text


def format_csv(
    rows: Sequence[Mapping[str, object]],
    columns: Sequence[str] | None = None,
    delimiter: str = ",",
) -> str:
    validate_delimiter(delimiter)
    if not rows:
        return ""
    headers = tuple(rows[0]) if columns is None else columns
    lines = [delimiter.join(_field(name, delimiter) for name in headers)]
    lines.extend(
        delimiter.join(_field(row.get(name), delimiter) for name in headers)
        for row in rows
    )
    return "\n".join(lines)


def _cell(value: object) -> str:
    kind = "Number" if type(value) in (int, float) else "String"
    text = escape(_text(value), {'"': "&quot;"})
    return f'<Cell><Data ss:Type="{kind}">{text}</Data></Cell>'


def format_excel(
    rows: Sequence[Mapping[str, object]], columns: Sequence[str] | None = None
) -> str:
    if not rows:
        return "\n".join(
            (
                *_EXCEL_HEADER[:2],
                "".join((*_EXCEL_HEADER[2:], "</Table></Worksheet></Workbook>")),
            )
        )
    headers = tuple(rows[0]) if columns is None else columns
    lines = [*_EXCEL_HEADER, "<Row>" + "".join(map(_cell, headers)) + "</Row>"]
    lines.extend(
        "<Row>" + "".join(_cell(row.get(name)) for name in headers) + "</Row>"
        for row in rows
    )
    return "\n".join((*lines, "</Table>", "</Worksheet>", "</Workbook>"))
