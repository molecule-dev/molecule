"""Seeded data generation for portable Molecule mock fixtures."""

import math
import re
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

from molecule_api import mock_server_samples as samples
from molecule_api.mock_server_scanner import SchemaDefinition

type Random = Callable[[], float]
type Generator = Callable[[Random, int], Any]
type SemanticRule = tuple[re.Pattern[str], Generator]

FIXTURE_NOW = datetime(2026, 4, 1, 12, tzinfo=UTC)
_WORD = 0xFFFFFFFF


def create_seeded_random(seed: int) -> Random:
    """Return a Mulberry32 stream matching JavaScript unsigned 32-bit arithmetic."""
    state = seed & _WORD

    def next_value() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & _WORD
        value = ((state ^ (state >> 15)) * (1 | state)) & _WORD
        mixed = ((value ^ (value >> 7)) * (61 | value)) & _WORD
        value = ((value + mixed) ^ value) & _WORD
        return (value ^ (value >> 14)) / 4294967296

    return next_value


def seed_from_path(app_type: str, path: str) -> int:
    value = 0
    encoded = f"{app_type}:{path}".encode("utf-16-le", errors="surrogatepass")
    for index in range(0, len(encoded), 2):
        value = (
            31 * value + int.from_bytes(encoded[index : index + 2], "little")
        ) & _WORD
    return value


def pick[T](rng: Random, choices: Sequence[T]) -> T | None:
    index = math.floor(rng() * len(choices))
    return choices[index] if choices else None


def random_int(rng: Random, minimum: int, maximum: int) -> int:
    return math.floor(rng() * (maximum - minimum + 1)) + minimum


def random_dollars(rng: Random, minimum: float, maximum: float) -> float:
    return math.floor((rng() * (maximum - minimum) + minimum) * 100 + 0.5) / 100


def _date(value: datetime) -> str:
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def recent_date(rng: Random, days_back: int = 90) -> str:
    return _date(FIXTURE_NOW - timedelta(days=math.floor(rng() * days_back)))


def future_date(rng: Random, days_ahead: int = 365) -> str:
    return _date(FIXTURE_NOW + timedelta(days=math.floor(rng() * days_ahead)))


def seeded_uuid(rng: Random) -> str:
    def digits(size: int) -> str:
        return "".join(f"{math.floor(rng() * 16):x}" for _ in range(size))

    return f"{digits(8)}-{digits(4)}-4{digits(3)}-{digits(4)}-{digits(12)}"


def _choose(*values: str) -> Generator:
    return lambda rng, _: pick(rng, values)


def _integer(minimum: int, maximum: int) -> Generator:
    return lambda rng, _: random_int(rng, minimum, maximum)


def _money(minimum: int, maximum: int) -> Generator:
    return lambda rng, _: random_dollars(rng, minimum, maximum)


def _email(rng: Random, _: int) -> str:
    first = str(pick(rng, samples.FIRST_NAMES)).lower()
    last = str(pick(rng, samples.LAST_NAMES)).lower()
    return f"{first}.{last}@{pick(rng, samples.EMAIL_DOMAINS)}"


def _image(index: int) -> str:
    return f"https://picsum.photos/seed/{index}/400/400"


DEFAULT_SEMANTIC_RULES: tuple[SemanticRule, ...] = (
    (re.compile(r"^id$|_id$"), lambda rng, _: seeded_uuid(rng)),
    (re.compile(r"^first_?name$", re.IGNORECASE), _choose(*samples.FIRST_NAMES)),
    (re.compile(r"^last_?name$", re.IGNORECASE), _choose(*samples.LAST_NAMES)),
    (
        re.compile(r"^name$|^display_?name$|^full_?name$", re.IGNORECASE),
        lambda rng, _: (
            f"{pick(rng, samples.FIRST_NAMES)} {pick(rng, samples.LAST_NAMES)}"
        ),
    ),
    (re.compile(r"^title$", re.IGNORECASE), _choose(*samples.REVIEW_TITLES)),
    (re.compile(r"^email$|_email$", re.IGNORECASE), _email),
    (
        re.compile(r"^amount$|^price$|^balance$|^total$|^subtotal$", re.IGNORECASE),
        _money(1, 5000),
    ),
    (
        re.compile(r"^target_amount$|^initial_balance$", re.IGNORECASE),
        _money(1000, 50000),
    ),
    (re.compile(r"^current_amount$|^spent$", re.IGNORECASE), _money(0, 20000)),
    (re.compile(r"^tax$", re.IGNORECASE), _money(0, 500)),
    (re.compile(r"^currency$", re.IGNORECASE), lambda _rng, _index: "USD"),
    (re.compile(r"^description$", re.IGNORECASE), _choose(*samples.MERCHANT_NAMES)),
    (
        re.compile(r"^body$|^content$|^text$", re.IGNORECASE),
        _choose(
            "Really impressed with the quality and attention to detail.",
            "Works exactly as described. Would buy again.",
            "Good value for the price. Shipping was fast too.",
            "This has become an essential part of my daily routine.",
            "The materials feel premium and durable.",
        ),
    ),
    (re.compile(r"^notes$", re.IGNORECASE), _choose(*samples.NOTES)),
    (
        re.compile(r"^reason$", re.IGNORECASE),
        _choose("adjustment", "restock", "return", "initial", "correction"),
    ),
    (
        re.compile(r"^category$|^category_name$", re.IGNORECASE),
        _choose(*samples.CATEGORY_NAMES),
    ),
    (re.compile(r"^institution$", re.IGNORECASE), _choose(*samples.INSTITUTION_NAMES)),
    (
        re.compile(r"^type$", re.IGNORECASE),
        _choose("checking", "savings", "credit", "investment"),
    ),
    (re.compile(r"^status$", re.IGNORECASE), lambda _rng, _index: "active"),
    (
        re.compile(r"^created_at$|^updated_at$|^date$", re.IGNORECASE),
        lambda rng, _: recent_date(rng),
    ),
    (re.compile(r"^target_date$", re.IGNORECASE), lambda rng, _: future_date(rng)),
    (
        re.compile(r"^featured$|^is_active$|^enabled$", re.IGNORECASE),
        lambda rng, _: rng() > 0.5,
    ),
    (
        re.compile(
            r"(revenue|earnings|sales|spend|spent|cost|payout|mrr|arr)$", re.IGNORECASE
        ),
        _money(500, 250000),
    ),
    (
        re.compile(
            r"^(total|num|count)[A-Z]|(posts|views|comments|claps|likes|followers|following|members|users|"
            r"orders|visitors|sessions|clicks|impressions|downloads|subscribers|projects|tasks|messages|"
            r"notifications|reviews|bookings|files|items|count)$",
            re.IGNORECASE | re.ASCII,
        ),
        _integer(12, 8400),
    ),
    (
        re.compile(
            r"(streak|streakdays|activedays|windowdays|days|weeks|months)$",
            re.IGNORECASE,
        ),
        _integer(1, 30),
    ),
    (re.compile(r"words", re.IGNORECASE), _integer(800, 42000)),
    (
        re.compile(
            r"(rate|percent|percentage|ratio|growth|change|completion|progress|score)$",
            re.IGNORECASE,
        ),
        _integer(1, 98),
    ),
    (
        re.compile(
            r"^(avg|average|mean)|(_avg|average|readtime|duration)$", re.IGNORECASE
        ),
        _integer(1, 60),
    ),
    (
        re.compile(r"^quantity$|^count$|^available$|^reserved$", re.IGNORECASE),
        _integer(0, 100),
    ),
    (re.compile(r"^rating$", re.IGNORECASE), _integer(3, 5)),
    (re.compile(r"^month$", re.IGNORECASE), _integer(1, 12)),
    (re.compile(r"^year$", re.IGNORECASE), lambda _rng, _index: 2026),
    (re.compile(r"^total_sold$", re.IGNORECASE), _integer(10, 500)),
    (re.compile(r"^page$", re.IGNORECASE), lambda _rng, _index: 1),
    (re.compile(r"^limit$", re.IGNORECASE), lambda _rng, _index: 20),
    (re.compile(r"^color$", re.IGNORECASE), _choose(*samples.COLORS)),
    (re.compile(r"^icon$", re.IGNORECASE), _choose(*samples.ICONS)),
    (re.compile(r"^sku$", re.IGNORECASE), _choose(*samples.SKUS)),
    (
        re.compile(r"^tags$", re.IGNORECASE),
        lambda rng, _: [pick(rng, samples.TAGS) for _ in range(random_int(rng, 1, 3))],
    ),
    (
        re.compile(r"^line1$|^address_line_?1$|^street$", re.IGNORECASE),
        lambda rng, _: (
            f"{random_int(rng, 100, 9999)} {pick(rng, samples.STREET_NAMES)}"
        ),
    ),
    (
        re.compile(r"^line2$|^address_line_?2$", re.IGNORECASE),
        lambda rng, _: f"Apt {random_int(rng, 1, 400)}" if rng() > 0.6 else "",
    ),
    (re.compile(r"^city$", re.IGNORECASE), _choose(*samples.CITIES)),
    (re.compile(r"^state$|^province$", re.IGNORECASE), _choose(*samples.STATES)),
    (
        re.compile(r"^postal_?code$|^zip_?code$|^zip$", re.IGNORECASE),
        lambda rng, _: str(random_int(rng, 10000, 99999)),
    ),
    (re.compile(r"^country$", re.IGNORECASE), _choose(*samples.COUNTRIES)),
    (
        re.compile(r"^image$|^image_url$|^avatar$|^thumbnail$", re.IGNORECASE),
        lambda _rng, index: _image(index),
    ),
    (
        re.compile(r"^images$|^thumbnails$", re.IGNORECASE),
        lambda _rng, index: [_image(index)],
    ),
    (
        re.compile(r"^url$|^link$", re.IGNORECASE),
        lambda _rng, index: f"https://example.com/item/{index}",
    ),
    (
        re.compile(r"^account_number$", re.IGNORECASE),
        lambda rng, _: f"****{random_int(rng, 1000, 9999)}",
    ),
    (
        re.compile(r"^payment_method_id$", re.IGNORECASE),
        lambda rng, _: f"pm_{seeded_uuid(rng).replace('-', '')[:24]}",
    ),
    (
        re.compile(r"^product_name$", re.IGNORECASE),
        lambda rng, _: (
            f"{pick(rng, samples.PRODUCT_ADJECTIVES)} {pick(rng, samples.PRODUCT_NOUNS)}"
        ),
    ),
    (re.compile(r"^variants$", re.IGNORECASE), lambda _rng, _index: []),
)


def apply_semantic_rules(
    field: str,
    rng: Random,
    index: int,
    rules: Sequence[SemanticRule] = DEFAULT_SEMANTIC_RULES,
) -> Any:
    for pattern, generate in rules:
        if pattern.search(field):
            return generate(rng, index)
    return None


def walk_schema(schema: SchemaDefinition, field: str, rng: Random, index: int) -> Any:
    match schema["type"]:
        case "ZodObject":
            return {
                name: walk_schema(value, name, rng, index)
                for name, value in schema.get("shape", {}).items()
            }
        case "ZodArray":
            element = schema.get("elementType", {"type": "ZodString"})
            count = schema.get("constraints", {}).get("min", 2)
            return [
                walk_schema(element, field, rng, index + position)
                for position in range(count)
            ]
        case "ZodString":
            semantic = apply_semantic_rules(field, rng, index)
            return semantic if isinstance(semantic, str) else f"mock-{field}-{index}"
        case "ZodNumber":
            semantic = apply_semantic_rules(field, rng, index)
            if type(semantic) in (int, float):
                return semantic
            constraints = schema.get("constraints", {})
            minimum = constraints.get("min", 0)
            if constraints.get("positive") and minimum <= 0:
                minimum = 1
            maximum = constraints.get("max", 1000)
            if constraints.get("int"):
                return math.floor(rng() * (maximum - minimum) + minimum)
            return random_dollars(rng, minimum, maximum)
        case "ZodBoolean":
            return rng() > 0.5
        case "ZodEnum":
            choices = schema.get("enumValues", [])
            return pick(rng, choices) if choices else "unknown"
        case "ZodDefault" | "ZodOptional" | "ZodNullable" | "ZodUnion":
            if schema["type"] == "ZodDefault" and "defaultValue" in schema:
                return schema["defaultValue"]
            inner = schema.get("innerType")
            return walk_schema(inner, field, rng, index) if inner is not None else None
        case "ZodLiteral":
            return schema.get("defaultValue")
        case "ZodAny" | "ZodUnknown":
            return None
        case _:
            semantic = apply_semantic_rules(field, rng, index)
            return semantic if semantic is not None else f"mock-{field}"


def generate_record(
    schema: SchemaDefinition | None, rng: Random, index: int
) -> dict[str, Any]:
    record = {
        "id": seeded_uuid(rng),
        "created_at": recent_date(rng),
        "updated_at": _date(FIXTURE_NOW),
    }
    if schema is not None and schema["type"] == "ZodObject":
        record.update(walk_schema(schema, "", rng, index))
    return record


def generate_records(
    schema: SchemaDefinition | None,
    count: int,
    app_type: str,
    path: str,
    *,
    seed: int | None = None,
) -> list[dict[str, Any]]:
    rng = create_seeded_random(seed_from_path(app_type, path) if seed is None else seed)
    return [generate_record(schema, rng, index) for index in range(count)]


_ARRAY_FIELD = re.compile(
    r"^(points|items|data|results|rows|recent|top|history|entries|list|series|breakdown|timeline|"
    r"activity|feed|chart|buckets|labels|datasets|trend|trends|posts|orders|transactions|events|"
    r"notifications|messages|members|users|categories|tags|reviews|sessions|logs)",
    re.IGNORECASE,
)
_CHART_SERIES = re.compile(
    r"^(points|series|trend|trends|history|timeline|chart|chartData|graph|daily|weekly|monthly|overTime|byDay)",
    re.IGNORECASE,
)
_BOOLEAN_FIELD = re.compile(
    r"^(is|has|can|show|enable|enabled|allow|allowed)[A-Z]?|active$|visible$|verified$|public$",
    re.IGNORECASE,
)


def _records(field: str, rng: Random) -> list[dict[str, Any]]:
    if _CHART_SERIES.search(field):
        rows = []
        for day in range(10, 17):
            value = random_int(rng, 20, 4000)
            rows.append(
                {
                    "date": f"2026-04-{day}",
                    "label": f"04-{day}",
                    **dict.fromkeys(
                        ("value", "views", "count", "amount", "total", "revenue"), value
                    ),
                }
            )
        return rows
    rows = []
    for index in range(1, 6):
        value = random_int(rng, 10, 9000)
        rows.append(
            {
                "id": seeded_uuid(rng),
                "title": f"Sample {field} {index}",
                "name": f"Sample {field} {index}",
                "label": f"Item {index}",
                "status": "published",
                "date": recent_date(rng),
                "createdAt": recent_date(rng),
                **dict.fromkeys(("views", "count", "value", "amount", "total"), value),
            }
        )
    return rows


def _field_value(field: str, rng: Random, index: int) -> Any:
    if _ARRAY_FIELD.search(field):
        return _records(field, rng)
    semantic = apply_semantic_rules(field, rng, index)
    if semantic is not None:
        return semantic
    if re.search(r"(_id$|^id$)", field, re.IGNORECASE):
        return seeded_uuid(rng)
    if re.search(r"(at$|date$|_date|timestamp)", field, re.IGNORECASE):
        return recent_date(rng)
    if _BOOLEAN_FIELD.search(field):
        return rng() > 0.5
    if re.search(r"(url|link|image|avatar|icon|photo)$", field, re.IGNORECASE):
        return _image(index)
    if re.search(
        r"(name|title|label|slug|description|bio|message|summary|text|subject|note|headline)$",
        field,
        re.IGNORECASE,
    ):
        return f"Sample {field}"
    if re.search(
        r"(theme|mode|status|state|type|tier|plan|role|level|visibility)$",
        field,
        re.IGNORECASE,
    ):
        return "active"
    if re.search(
        r"(preferences|settings|config|metadata|^meta$|options|oauthdata|profile|address|location)$",
        field,
        re.IGNORECASE,
    ):
        return {}
    return random_int(rng, 1, 1200)


def synthesize_single_object(
    fields: Sequence[str], app_type: str, path: str
) -> dict[str, Any]:
    rng = create_seeded_random(seed_from_path(app_type, path))
    return {
        field: _field_value(field, rng, index) for index, field in enumerate(fields)
    }
