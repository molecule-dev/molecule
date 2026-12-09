"""Behavioral parity for slug, ranking, and SM-2 utilities."""

import re
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.database import DataStore
from molecule_api.rank_score import RankContext, RankItem, rank_score, to_epoch_ms
from molecule_api.slug import slugify, unique_slug, unique_slug_in_table
from molecule_api.spaced_repetition import initial_sm2_state, review_sm2


async def test_slug_normalization_candidate_order_and_exhaustion():
    assert slugify("Straße & Øresund Café") == "strasse-oresund-cafe"
    assert slugify("foo bar baz", separator="_", max_length=9) == "foo_bar"
    assert slugify("👋") == ""
    assert slugify("same words", separator="") == ""
    calls = []

    async def taken(slug):
        calls.append(slug)
        return slug != "cafe-3"

    assert await unique_slug("Café", taken) == "cafe-3"
    assert calls == ["cafe", "cafe-2", "cafe-3"]
    assert await unique_slug("👋", lambda _: False, fallback="listing") == "listing"
    suffixed = await unique_slug("Café", lambda _: False, always_suffix=True)
    assert re.fullmatch(r"cafe-[a-z0-9]{6}", suffixed)
    with pytest.raises(ValueError, match="every candidate"):
        await unique_slug("Café", lambda _: True, max_numbered=3)


async def test_slug_lookup_uses_the_bonded_store_and_excludes_the_current_row():
    pool = SQLitePool(":memory:")
    await pool.open()
    try:
        await pool.query("CREATE TABLE items (id TEXT PRIMARY KEY, slug TEXT UNIQUE)")
        store = DataStore(pool)
        await store.create("items", {"id": "one", "slug": "a-title"})
        assert (
            await unique_slug_in_table(store, "items", "slug", "A title") == "a-title-2"
        )
        assert (
            await unique_slug_in_table(
                store, "items", "slug", "A title", exclude_id="one"
            )
            == "a-title"
        )
    finally:
        await pool.close()


def test_rank_algorithms_and_timestamp_normalization():
    time = "2026-03-01T00:00:00Z"
    context = RankContext("2026-03-01T02:00:00Z", gravity=2)
    item = RankItem(12, 2, time)
    assert rank_score("hn", item, context) == 9 / 16
    assert rank_score("reddit-hot", item, context) == pytest.approx(0.84)
    assert 0 < rank_score("reddit-best", item, context) < 1
    assert rank_score("reddit-controversial", item, context) == pytest.approx(14 / 6)
    assert rank_score("recency", item, context) == 1 / 16
    assert rank_score("score", item, context) == 10
    assert rank_score("reddit-best", RankItem(0, 0, time), context) == 0
    assert to_epoch_ms(datetime(2026, 3, 1, tzinfo=UTC)) == to_epoch_ms(time)
    with pytest.raises(TypeError):
        to_epoch_ms("yesterday")


def test_sm2_success_failure_and_exact_time_across_daylight_saving():
    start = datetime(2026, 3, 28, 12, tzinfo=ZoneInfo("Europe/Tallinn"))
    card = initial_sm2_state(start)
    first = review_sm2(card, 5, now=start)
    second = review_sm2(first, 5, now=start)
    third = review_sm2(second, 5, now=start)
    failure = review_sm2(third, 0, now=start)
    assert first.next_review - start.astimezone(UTC) == timedelta(hours=24)
    assert (
        first.interval_days == 1
        and second.interval_days == 6
        and third.interval_days == 17
    )
    assert (
        failure.repetitions == 0 and failure.lapses == 1 and failure.interval_days == 1
    )
    assert card.repetitions == 0 and card.lapses == 0
