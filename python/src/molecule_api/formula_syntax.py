"""A1 references and a parser for the Molecule spreadsheet formula grammar."""

import re
from collections.abc import Iterator
from typing import Literal, NotRequired, TypedDict, cast

type FormulaErrorCode = Literal[
    "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#CIRC!"
]
type BinaryOperator = Literal[
    "+", "-", "*", "/", "^", "&", "=", "<>", "<", "<=", ">", ">="
]
type UnaryOperator = Literal["+", "-", "%"]
type TokenKind = Literal[
    "number",
    "string",
    "boolean",
    "error",
    "reference",
    "range",
    "identifier",
    "op",
    "lparen",
    "rparen",
    "comma",
]

_ERRORS: tuple[FormulaErrorCode, ...] = (
    "#DIV/0!",
    "#VALUE!",
    "#REF!",
    "#NAME?",
    "#NUM!",
    "#N/A",
    "#CIRC!",
)
_CELL = re.compile(r"\$?([A-Za-z]+)\$?([0-9]+)")
_NUMBER = re.compile(r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]*)?")
_FLOAT = re.compile(r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
_IDENTIFIER = re.compile(r"[a-zA-Z_$][a-zA-Z0-9_$.:]*")
_STRING = re.compile(r'"(?:[^"]|"")*"')
_PUNCTUATION: dict[str, TokenKind] = {"(": "lparen", ")": "rparen", ",": "comma"}
_PRECEDENCE = {
    "=": 1,
    "<>": 1,
    "<": 1,
    "<=": 1,
    ">": 1,
    ">=": 1,
    "&": 2,
    "+": 3,
    "-": 3,
    "*": 4,
    "/": 4,
    "^": 5,
}


class CellCoord(TypedDict):
    col: int
    row: int


class CellRange(TypedDict):
    start: CellCoord
    end: CellCoord


class Token(TypedDict):
    kind: TokenKind
    value: str
    position: int
    errorCode: NotRequired[FormulaErrorCode]


class NumberLiteralNode(TypedDict):
    kind: Literal["number"]
    value: float


class StringLiteralNode(TypedDict):
    kind: Literal["string"]
    value: str


class BooleanLiteralNode(TypedDict):
    kind: Literal["boolean"]
    value: bool


class ErrorLiteralNode(TypedDict):
    kind: Literal["errorLiteral"]
    code: FormulaErrorCode


class ReferenceNode(TypedDict):
    kind: Literal["reference"]
    coord: CellCoord
    text: str


class RangeNode(TypedDict):
    kind: Literal["range"]
    range: CellRange
    text: str


class UnaryOpNode(TypedDict):
    kind: Literal["unary"]
    op: UnaryOperator
    operand: "AstNode"


class BinaryOpNode(TypedDict):
    kind: Literal["binary"]
    op: BinaryOperator
    left: "AstNode"
    right: "AstNode"


class FunctionCallNode(TypedDict):
    kind: Literal["call"]
    name: str
    args: list["AstNode"]


type AstNode = (
    NumberLiteralNode
    | StringLiteralNode
    | BooleanLiteralNode
    | ErrorLiteralNode
    | ReferenceNode
    | RangeNode
    | UnaryOpNode
    | BinaryOpNode
    | FunctionCallNode
)


def column_letters_to_index(letters: str) -> int:
    total = 0
    for letter in letters.upper():
        code = ord(letter) - ord("A") + 1
        if not 1 <= code <= 26:
            raise ValueError(f"Invalid column letter: {letters}")
        total = total * 26 + code
    return total - 1


def column_index_to_letters(index: int) -> str:
    if type(index) is not int or index < 0:
        raise ValueError(f"Invalid column index: {index}")
    letters = []
    remaining = index + 1
    while remaining:
        remaining, remainder = divmod(remaining - 1, 26)
        letters.append(chr(ord("A") + remainder))
    return "".join(reversed(letters))


def parse_cell_reference(ref: str) -> CellCoord | None:
    match = _CELL.fullmatch(ref)
    if not match:
        return None
    row = int(match[2]) - 1
    return {"col": column_letters_to_index(match[1]), "row": row} if row >= 0 else None


def parse_cell_range(ref: str) -> CellRange | None:
    left, _, right = ref.partition(":")
    first = parse_cell_reference(left)
    last = parse_cell_reference(right)
    if first is None or last is None:
        return None
    return {
        "start": {
            "col": min(first["col"], last["col"]),
            "row": min(first["row"], last["row"]),
        },
        "end": {
            "col": max(first["col"], last["col"]),
            "row": max(first["row"], last["row"]),
        },
    }


def format_cell_reference(coord: CellCoord) -> str:
    return f"{column_index_to_letters(coord['col'])}{coord['row'] + 1}"


def iterate_range(cells: CellRange) -> Iterator[CellCoord]:
    for row in range(cells["start"]["row"], cells["end"]["row"] + 1):
        for col in range(cells["start"]["col"], cells["end"]["col"] + 1):
            yield {"col": col, "row": row}


def coord_key(coord: CellCoord) -> str:
    return f"{coord['col']},{coord['row']}"


def tokenize(source: str) -> list[Token]:
    tokens: list[Token] = []
    offset = 0
    position = 0
    while offset < len(source):
        char = source[offset]
        if char in " \t\n\r":
            offset += 1
            position += 1
            continue
        kind: TokenKind
        length: int
        if char == '"':
            match = _STRING.match(source, offset)
            if match is None:
                raise ValueError(f"Unterminated string literal at position {position}")
            kind, length = "string", len(match[0])
            value = match[0][1:-1].replace('""', '"')
        elif char == "#":
            error = next(
                (code for code in _ERRORS if source.startswith(code, offset)), None
            )
            if error is None:
                raise ValueError(f"Unrecognized error code at position {position}")
            tokens.append(
                {
                    "kind": "error",
                    "value": error,
                    "position": position,
                    "errorCode": error,
                }
            )
            offset += len(error)
            position += len(error)
            continue
        elif number := _NUMBER.match(source, offset):
            kind, value = "number", number[0]
            length = len(value)
        elif identifier := _IDENTIFIER.match(source, offset):
            value = identifier[0]
            length = len(value)
            if value.upper() in {"TRUE", "FALSE"}:
                kind, value = "boolean", value.upper()
            elif _CELL.fullmatch(value):
                kind = "reference"
            else:
                left, sep, right = value.partition(":")
                kind = (
                    "range"
                    if sep and _CELL.fullmatch(left) and _CELL.fullmatch(right)
                    else "identifier"
                )
        elif char in "+-*/^&=<>%":
            value = source[offset : offset + 2]
            if value not in {"<=", ">=", "<>"}:
                value = char
            kind, length = "op", len(value)
        elif char in _PUNCTUATION:
            kind, value, length = _PUNCTUATION[char], char, 1
        else:
            raise ValueError(f"Unexpected character {char!r} at position {position}")
        tokens.append({"kind": kind, "value": value, "position": position})
        position += length + sum(
            ord(item) > 0xFFFF for item in source[offset : offset + length]
        )
        offset += length
    return tokens


class _Parser:
    def __init__(self, tokens: list[Token]) -> None:
        self.tokens = tokens
        self.position = 0

    def peek(self) -> Token | None:
        return self.tokens[self.position] if self.position < len(self.tokens) else None

    def consume(self) -> Token:
        token = self.peek()
        if token is None:
            raise ValueError("Unexpected end of formula")
        self.position += 1
        return token

    def accept(self, kind: TokenKind) -> bool:
        token = self.peek()
        if token is None or token["kind"] != kind:
            return False
        self.consume()
        return True

    def close(self) -> None:
        token = self.consume()
        if token["kind"] != "rparen":
            raise ValueError(f"Expected ')' at position {token['position']}")

    def expression(self, minimum: int = 1) -> AstNode:
        left = self.prefix()
        token = self.peek()
        if token is not None and token["kind"] == "op" and token["value"] == "%":
            self.consume()
            left = {"kind": "unary", "op": "%", "operand": left}
        while (token := self.peek()) is not None and token["kind"] == "op":
            operator = token["value"]
            precedence = _PRECEDENCE.get(operator, 0)
            if precedence < minimum:
                break
            self.consume()
            right = self.expression(precedence + (operator != "^"))
            left = {
                "kind": "binary",
                "op": cast(BinaryOperator, operator),
                "left": left,
                "right": right,
            }
        return left

    def prefix(self) -> AstNode:
        token = self.consume()
        value = token["value"]
        match token["kind"]:
            case "op" if value in {"+", "-"}:
                return {
                    "kind": "unary",
                    "op": "+" if value == "+" else "-",
                    "operand": self.prefix(),
                }
            case "number":
                match = _FLOAT.match(value)
                assert match is not None
                return {"kind": "number", "value": float(match[0])}
            case "string":
                return {"kind": "string", "value": value}
            case "boolean":
                return {"kind": "boolean", "value": value == "TRUE"}
            case "error":
                return {"kind": "errorLiteral", "code": token["errorCode"]}
            case "reference":
                if (coord := parse_cell_reference(value)) is not None:
                    return {"kind": "reference", "coord": coord, "text": value}
                raise ValueError(
                    f"Invalid reference {value!r} at position {token['position']}"
                )
            case "range":
                if (cells := parse_cell_range(value)) is not None:
                    return {"kind": "range", "range": cells, "text": value}
                raise ValueError(
                    f"Invalid range {value!r} at position {token['position']}"
                )
            case "identifier":
                arguments: list[AstNode] = []
                if self.accept("lparen") and not self.accept("rparen"):
                    arguments.append(self.expression())
                    while self.accept("comma"):
                        arguments.append(self.expression())
                    self.close()
                return {"kind": "call", "name": value.upper(), "args": arguments}
            case "lparen":
                node = self.expression()
                self.close()
                return node
            case _:
                raise ValueError(
                    f"Unexpected token {value!r} at position {token['position']}"
                )


def parse_formula(source: str) -> AstNode:
    stripped = source.lstrip()
    tokens = tokenize(stripped[1:] if stripped.startswith("=") else source)
    if not tokens:
        raise ValueError("Empty formula")
    parser = _Parser(tokens)
    node = parser.expression()
    if (token := parser.peek()) is not None:
        raise ValueError(
            f"Unexpected token {token['value']!r} at position {token['position']}"
        )
    return node
