"""Normalize URL slugs and allocate an available slug through a lookup."""

import inspect
import re
from collections.abc import Awaitable, Callable, Iterator
from secrets import choice
from string import ascii_lowercase, digits
from unicodedata import category, normalize

from molecule_api.database import DataStore

_FOLDS = str.maketrans(
    {
        "ß": "ss",
        "æ": "ae",
        "œ": "oe",
        "ø": "o",
        "đ": "d",
        "ð": "d",
        "þ": "th",
        "ł": "l",
        "ı": "i",
    }
)


def slugify(text: str, *, separator: str = "-", max_length: int = 80) -> str:
    """Fold accents and truncate at a word boundary when possible."""
    if not separator:
        return ""
    folded = "".join(
        char for char in normalize("NFKD", text) if not category(char).startswith("M")
    )
    words = re.findall(r"[a-z0-9]+", folded.lower().translate(_FOLDS))
    slug = separator.join(words)
    if len(slug) > max_length:
        cut = slug[:max_length]
        boundary = cut.rfind(separator)
        slug = cut[:boundary] if boundary >= max_length / 2 else cut
    return slug.removesuffix(separator)


def _suffix(length: int) -> str:
    return "".join(choice(ascii_lowercase + digits) for _ in range(length))


def _candidates(
    base: str, separator: str, max_numbered: int, always_suffix: bool
) -> Iterator[str]:
    if always_suffix:
        for _ in range(5):
            yield base + separator + _suffix(6)
    else:
        yield base
        for number in range(2, max_numbered + 1):
            yield base + separator + str(number)
    for _ in range(10):
        yield base + separator + _suffix(12)


async def unique_slug(
    text: str,
    is_taken: Callable[[str], bool | Awaitable[bool]],
    *,
    separator: str = "-",
    max_length: int = 80,
    max_numbered: int = 20,
    always_suffix: bool = False,
    fallback: str = "item",
) -> str:
    """Find a free plain, numbered, or randomized slug with a bounded lookup budget."""
    base = (
        slugify(text, separator=separator, max_length=max_length) or fallback or "item"
    )
    for candidate in _candidates(base, separator, max_numbered, always_suffix):
        result = is_taken(candidate)
        taken = await result if inspect.isawaitable(result) else result
        if not taken:
            return candidate
    raise ValueError(f'No free slug for "{base}": every candidate was reported taken')


async def unique_slug_in_table(
    store: DataStore,
    table: str,
    column: str,
    text: str,
    *,
    exclude_id: str | None = None,
    separator: str = "-",
    max_length: int = 80,
    max_numbered: int = 20,
    always_suffix: bool = False,
    fallback: str = "item",
) -> str:
    """Check slug uniqueness through the current database store."""

    async def taken(candidate: str) -> bool:
        row = await store.find_one(table, **{column: candidate})
        return row is not None and (exclude_id is None or row.get("id") != exclude_id)

    return await unique_slug(
        text,
        taken,
        separator=separator,
        max_length=max_length,
        max_numbered=max_numbered,
        always_suffix=always_suffix,
        fallback=fallback,
    )
