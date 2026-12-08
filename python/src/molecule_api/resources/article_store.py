"""Article persistence queries shared by the Python database bonds."""

from molecule_api.database import DataStore, Row


class ArticleStore:
    """Store and page articles with publication, author, search and tag filters."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def find_parent(
        self, reference: str, canonical_id: str | None, *, lock: bool = False
    ) -> Row | None:
        """Resolve an attachment parent by its UUID, falling back to the slug."""
        find = self.store.find_one_for_update if lock else self.store.find_one
        if canonical_id is not None:
            row = await find("articles", id=canonical_id)
            if row is not None:
                return row
        return await find("articles", slug=reference)

    async def replace_tags(self, article_id: str, tags: list[str]) -> None:
        """Maintain the tag join table in submission order."""
        await self.store.delete("article_tags", articleId=article_id)
        for position, tag in enumerate(tags):
            await self.store.create(
                "article_tags",
                {"articleId": article_id, "tag": tag, "position": position},
            )

    async def page(
        self,
        *,
        status: str | None,
        author: str | None,
        tag: str | None,
        search: str | None,
        limit: int,
        offset: int,
        followed_by: str | None = None,
        favorited_by: str | None = None,
        matching_ids: set[str] | None = None,
    ) -> tuple[list[Row], int]:
        """Return ordered article rows and a total using identical predicates."""
        clauses = []
        values = []

        if matching_ids is not None and not matching_ids:
            return [], 0

        def bind(value: str) -> str:
            values.append(value)
            return f"${len(values)}"

        if status:
            clauses.append(f'a."status" = {bind(status)}')
        if author:
            clauses.append(f'a."authorId" = {bind(author)}')
        if followed_by:
            clauses.append(
                'EXISTS (SELECT 1 FROM "follows" f WHERE f."targetType" = \'user\' '
                f'AND f."followerId" = {bind(followed_by)} '
                'AND f."targetId" = CAST(a."authorId" AS TEXT))'
            )
        if favorited_by:
            clauses.append(
                'EXISTS (SELECT 1 FROM "reactions" r WHERE r."resourceType" = \'article\' '
                "AND r.\"type\" = 'favorite' "
                f'AND r."userId" = {bind(favorited_by)} '
                'AND r."resourceId" = CAST(a."id" AS TEXT))'
            )
        if tag:
            clauses.append(
                f'EXISTS (SELECT 1 FROM "article_tags" t WHERE t."articleId" = a."id" AND t."tag" = {bind(tag)})'
            )
        if search:
            escaped = search.replace("!", "!!").replace("%", "!%").replace("_", "!_")
            marker = bind(f"%{escaped.lower()}%")
            terms = [
                f"LOWER(a.\"{field}\") LIKE {marker} ESCAPE '!'"
                for field in ("title", "description", "body", "tagList")
            ]
            clauses.append(f"({' OR '.join(terms)})")
        if matching_ids is not None:
            # Canonical UUIDs are safe delimiters and keep even large result sets
            # within the drivers' bound-parameter limits.
            candidates = bind(f",{','.join(sorted(matching_ids))},")
            clauses.append(f"{candidates} LIKE '%,' || CAST(a.\"id\" AS TEXT) || ',%'")
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        count = await self.store.database.query(
            f'SELECT COUNT(*) AS count FROM "articles" a{where}', values
        )
        rows = await self.store.database.query(
            f'SELECT a.* FROM "articles" a{where} ORDER BY a."createdAt" DESC LIMIT ${len(values) + 1} OFFSET ${len(values) + 2}',
            (*values, limit, offset),
        )
        return rows.rows, int(count.rows[0]["count"])

    async def tags(self, limit: int | None) -> list[Row]:
        """Count only tags on published posts."""
        sql = (
            'SELECT t."tag", COUNT(*) AS "count" FROM "article_tags" t '
            'JOIN "articles" a ON a."id" = t."articleId" WHERE a."status" = $1 '
            'GROUP BY t."tag" ORDER BY "count" DESC, t."tag" ASC'
        )
        if limit is None:
            return (await self.store.database.query(sql, ("published",))).rows
        return (
            await self.store.database.query(sql + " LIMIT $2", ("published", limit))
        ).rows
