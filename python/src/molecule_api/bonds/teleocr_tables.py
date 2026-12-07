"""Render TeleOCR table tokens and normalize formula output."""

import re
from dataclasses import dataclass
from html import escape
from html.parser import HTMLParser
from itertools import takewhile

_ROW, _FULL, _EMPTY, _LEFT, _ABOVE, _MERGED = (
    "<nl>",
    "<fcel>",
    "<ecel>",
    "<lcel>",
    "<ucel>",
    "<xcel>",
)
OTSL_TOKENS = (_ROW, _FULL, _EMPTY, _LEFT, _ABOVE, _MERGED)
_TOKENS = frozenset(OTSL_TOKENS)
_TOKEN_PATTERN = re.compile("(" + "|".join(map(re.escape, OTSL_TOKENS)) + ")")
_ACROSS = {_LEFT, _MERGED}
_DOWN = {_ABOVE, _MERGED}
_TABLE_TAGS = {
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "td",
    "th",
    "caption",
    "colgroup",
    "col",
    "b",
    "strong",
    "i",
    "em",
    "br",
    "sup",
    "sub",
    "span",
}
_ATTRIBUTES = {
    "rowspan",
    "colspan",
    "span",
    "border",
    "align",
    "scope",
    "class",
    "title",
}


class _TableMarkup(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.safe = True

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.safe = (
            self.safe
            and tag in _TABLE_TAGS
            and all(name in _ATTRIBUTES for name, _ in attrs)
        )

    def handle_endtag(self, tag: str) -> None:
        self.safe = self.safe and tag in _TABLE_TAGS

    def handle_decl(self, decl: str) -> None:
        self.safe = False

    def handle_pi(self, data: str) -> None:
        self.safe = False


@dataclass(frozen=True)
class _Cell:
    text: str
    row: int
    column: int
    rows: int
    columns: int

    def html(self) -> str:
        attrs = f' rowspan="{self.rows}"' if self.rows > 1 else ""
        if self.columns > 1:
            attrs += f' colspan="{self.columns}"'
        return f"<td{attrs}>{escape(self.text)}</td>"


def _rows(tokens: list[str]) -> list[list[str]]:
    rows: list[list[str]] = []
    row: list[str] = []
    for token in tokens:
        if token == _ROW:
            if row:
                rows.append(row)
            row = []
        else:
            row.append(token)
    if row:
        rows.append(row)
    return rows


def _cells(parts: list[str], rows: list[list[str]]) -> list[_Cell]:
    cells = []
    row = column = 0
    for index, part in enumerate(parts):
        if part == _ROW:
            row, column = row + 1, 0
            continue
        if part not in _TOKENS:
            continue
        if part in (_FULL, _EMPTY):
            following = parts[index + 1] if index + 1 < len(parts) else ""
            has_text = part == _FULL and following not in _TOKENS
            after = index + (2 if has_text else 1)
            take_right = (
                after < len(parts) and parts[after] in _ACROSS and row < len(rows)
            )
            rights = rows[row][column + 1 :] if take_right else ()
            below = (
                entry[column] if column < len(entry) else _EMPTY
                for entry in rows[row + 1 :]
            )
            width = 1 + sum(1 for _ in takewhile(_ACROSS.__contains__, rights))
            height = 1 + sum(1 for _ in takewhile(_DOWN.__contains__, below))
            cells.append(
                _Cell(following.strip() if has_text else "", row, column, height, width)
            )
        column += 1
    return cells


def convert_otsl_to_html(value: str) -> str:
    """Render rows and merged cells, escaping text from the OCR model."""
    if value.startswith("<table") and value.endswith("</table>"):
        parser = _TableMarkup()
        parser.feed(value)
        parser.close()
        return value if parser.safe else ""
    rows = _rows(_TOKEN_PATTERN.findall(value))
    if not rows:
        return ""
    parts = [part for part in _TOKEN_PATTERN.split(value) if part.strip()]
    cells = _cells(parts, rows)
    if not cells:
        return ""
    width = max(map(len, rows))
    grid: list[dict[int, _Cell]] = [{} for _ in rows]
    for cell in cells:
        for row in range(cell.row, min(cell.row + cell.rows, len(rows))):
            for column in range(cell.column, min(cell.column + cell.columns, width)):
                grid[row][column] = cell
    output = ["<table>"]
    for row, entries in enumerate(grid):
        output.append("<tr>")
        output.extend(
            cell.html()
            for column, cell in sorted(entries.items())
            if cell.row == row and cell.column == column
        )
        output.append("</tr>")
    output.append("</table>")
    return "".join(output)


def format_formula(value: str) -> str:
    content = value.strip().removeprefix(r"\[").removesuffix(r"\]").strip()
    return (
        content
        if content.startswith("$") and content.endswith("$")
        else f"$${content}$$"
    )
