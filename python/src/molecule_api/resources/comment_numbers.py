"""Persist stable integer identities alongside each numbered comment UUID."""

from collections.abc import Sequence

from molecule_api.database import DataStore

_TABLE = "comment_numbers"


class CommentNumbers:
    """Allocate and look up comment numbers on both supported database bonds."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def allocate(self, comment_id: str) -> int:
        """Get or allocate a number, retrying concurrent writes without aborting a transaction."""
        for _ in range(32):
            existing = await self.store.find_one(_TABLE, commentId=comment_id)
            if existing is not None:
                return existing["number"]
            # The unique keys arbitrate simultaneous allocations. A new statement
            # sees the winner's number before choosing the next one.
            result = await self.store.database.query(
                'INSERT INTO "comment_numbers" ("number", "commentId") '
                'SELECT COALESCE(MAX("number"), 0) + 1, $1 FROM "comment_numbers" '
                'WHERE TRUE ON CONFLICT DO NOTHING RETURNING "number"',
                (comment_id,),
            )
            if result.rows:
                return result.rows[0]["number"]
        raise RuntimeError("Comment numbering did not complete after concurrent writes")

    async def for_comments(self, comment_ids: Sequence[str]) -> dict[str, int]:
        """Look up existing numbers in a page without giving imported comments new numbers."""
        ids = tuple(dict.fromkeys(comment_ids))
        if not ids:
            return {}
        params = ", ".join(f"${position}" for position in range(1, len(ids) + 1))
        result = await self.store.database.query(
            f'SELECT "commentId", "number" FROM "comment_numbers" WHERE "commentId" IN ({params})',
            ids,
        )
        return {row["commentId"]: row["number"] for row in result.rows}

    async def comment_id(self, number: int) -> str | None:
        """Resolve a supported positive integer number back to its UUID."""
        if type(number) is not int or not 1 <= number <= 2**31 - 1:
            return None
        row = await self.store.find_one(_TABLE, number=number)
        return row["commentId"] if row is not None else None
