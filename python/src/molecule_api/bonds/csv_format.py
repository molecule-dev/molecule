"""CSV and SpreadsheetML formatting for imported and exported records."""

import re
from collections.abc import Iterator, Mapping, Sequence
from xml.sax.saxutils import escape

from molecule_api.js_values import js_string

_NUMERIC_STRING = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
_XML_ESCAPES = {'"': "&quot;"}
_EXCEL_HEADER = (
    '<?xml version="1.0"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
)


def validate_delimiter(delimiter: str) -> str:
    if len(delimiter) != 1 or delimiter in {'"', "\r", "\n", "\0"}:
        raise ValueError("The CSV delimiter must be one non-quote character")
    return delimiter


def parse_csv(
    text: str, delimiter: str = ",", *, max_rows: int | None = None
) -> list[dict[str, str]]:
    rows = (
        row
        for row in _rows(text.removeprefix("\ufeff"), validate_delimiter(delimiter))
        if any(row)
    )
    headers = next(rows, ())
    records = []
    for row in rows:
        if max_rows is not None and len(records) >= max_rows:
            raise ValueError(
                f"This CSV has more than {max_rows} rows, and was not read past that. "
                "Pass a larger maxImportRows to the provider to import it."
            )
        records.append(
            {
                name: row[index] if index < len(row) else ""
                for index, name in enumerate(headers)
            }
        )
    return records


def _rows(text: str, delimiter: str) -> Iterator[list[str]]:
    separator = re.compile(f'[{re.escape(delimiter)}"\r\n]')
    row: list[str] = []
    field: list[str] = []
    index = 0
    quoted = False
    while index < len(text):
        if quoted:
            end = text.find('"', index)
            if end < 0:
                break
            field.append(text[index:end])
            index = end + 1
            if text.startswith('"', index):
                field.append('"')
                index += 1
            else:
                quoted = False
            continue
        match = separator.search(text, index)
        if match is None:
            break
        field.append(text[index : match.start()])
        character = match[0]
        index = match.end()
        if character == '"':
            quoted = True
            continue
        row.append("".join(field))
        field.clear()
        if character != delimiter:
            if character == "\r" and text.startswith("\n", index):
                index += 1
            yield row
            row = []
    row.append("".join((*field, text[index:])))
    yield row


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, (bool, int, float, str, list, tuple, Mapping)):
        return js_string(value)
    return str(value)


def _headers(row: Mapping[str, object], columns: Sequence[str] | None) -> Sequence[str]:
    if columns is not None:
        return columns
    indices, named = [], []
    for key in row:
        if (
            key.isascii()
            and key.isdecimal()
            and len(key) <= 10
            and key == str(int(key))
            and int(key) < 2**32 - 1
        ):
            indices.append(key)
        else:
            named.append(key)
    return [*sorted(indices, key=int), *named]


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
    headers = _headers(rows[0], columns)
    lines = [delimiter.join(_field(name, delimiter) for name in headers)]
    lines.extend(
        delimiter.join(_field(row.get(name), delimiter) for name in headers)
        for row in rows
    )
    return "\n".join(lines)


def _cell(value: object) -> str:
    kind = "Number" if type(value) in (int, float) else "String"
    text = escape(_text(value), _XML_ESCAPES)
    return f'<Cell><Data ss:Type="{kind}">{text}</Data></Cell>'


def format_excel(
    rows: Sequence[Mapping[str, object]],
    columns: Sequence[str] | None = None,
    *,
    worksheet: str = "Sheet1",
) -> str:
    sheet = f'<Worksheet ss:Name="{escape(worksheet, _XML_ESCAPES)}">'
    header = (*_EXCEL_HEADER, sheet, "<Table>")
    if not rows:
        return "\n".join(
            (
                *header[:2],
                "".join((*header[2:], "</Table></Worksheet></Workbook>")),
            )
        )
    headers = _headers(rows[0], columns)
    lines = [*header, "<Row>" + "".join(map(_cell, headers)) + "</Row>"]
    lines.extend(
        "<Row>" + "".join(_cell(row.get(name)) for name in headers) + "</Row>"
        for row in rows
    )
    return "\n".join((*lines, "</Table>", "</Worksheet>", "</Workbook>"))
