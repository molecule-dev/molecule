"""Public user display fields fetched through the app's bonded database."""

from collections.abc import Sequence
from typing import TypedDict, cast

from molecule_api.database import DataStore


class PublicProfile(TypedDict):
    id: str
    username: str | None
    name: str | None
    bio: str | None
    avatar: str | None


async def get_public_profiles(
    store: DataStore, user_ids: Sequence[str], *, table_name: str = "users"
) -> dict[str, PublicProfile]:
    """Fetch a page of public accounts in one query, excluding missing accounts."""
    ids = tuple(dict.fromkeys(user_ids))
    if not ids:
        return {}
    rows = await store.find_many(
        table_name,
        {
            "where": [{"field": "id", "operator": "in", "value": ids}],
            "select": ("id", "username", "name", "bio", "avatar"),
        },
    )
    return {
        str(row["id"]): PublicProfile(
            id=str(row["id"]),
            username=cast(str | None, row.get("username")),
            name=cast(str | None, row.get("name")),
            bio=cast(str | None, row.get("bio")),
            avatar=cast(str | None, row.get("avatar")),
        )
        for row in rows
    }
