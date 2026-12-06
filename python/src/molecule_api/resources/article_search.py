"""Maintain article search documents and collect the provider's matching IDs."""

import json
import logging

from molecule_api.database import Row
from molecule_api.search import IndexSchema, SearchProvider
from molecule_api.session import resource_id

logger = logging.getLogger(__name__)
_INDEX = "articles"
_SCHEMA: IndexSchema = {
    "fields": {
        "title": "text",
        "description": "text",
        "body": "text",
        "tagList": "text",
    },
    "searchableFields": ["title", "description", "body", "tagList"],
}


class ArticleSearch:
    """Use a search bond for textual matches while article storage enforces visibility."""

    def __init__(self, provider: SearchProvider) -> None:
        self.provider = provider

    async def sync(self, row: Row) -> None:
        """Refresh the index document from the persisted article fields."""
        await self.provider.create_index(_INDEX, _SCHEMA)
        await self.provider.index(
            _INDEX,
            row["id"],
            {
                "title": row["title"],
                "description": row["description"],
                "body": row["body"],
                "tagList": json.loads(row["tagList"]),
            },
        )

    async def delete(self, article_id: str) -> None:
        """Drop an index document after deletion, including when the index is absent."""
        try:
            await self.provider.delete(_INDEX, article_id)
        except Exception as error:  # noqa: BLE001 - storage remains authoritative after deletion
            logger.warning(
                "Article search deletion did not complete (%s)", type(error).__name__
            )

    async def matches(self, text: str) -> set[str]:
        """Gather valid article IDs from bounded provider pages."""
        await self.provider.create_index(_INDEX, _SCHEMA)
        matches = set()
        per_page = 1000
        page = 1
        while True:
            result = await self.provider.search(
                _INDEX, {"text": text, "page": page, "perPage": per_page}
            )
            hits = result["hits"]
            matches.update(
                id_value
                for hit in hits
                if (id_value := resource_id(hit["id"])) is not None
            )
            if len(hits) < per_page or page * per_page >= result["total"]:
                return matches
            page += 1
