"""Polymorphic follow relationships and their HTTP routes."""

from collections.abc import Iterable

from fastapi import APIRouter, Request, Response

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    resource_operation,
    resource_pagination,
)
from molecule_api.session import Sessions

_TABLE = "follows"
_KEY = ("followerId", "targetType", "targetId")


def _require_target(target_type: str, target_id: str) -> None:
    if not target_type or not target_id:
        raise ApiError(
            400, "follow.error.missingTarget", "Target type and ID are required"
        )


class Follows:
    """Create, remove, and query relationships by their canonical target ID."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def follow(self, follower_id: str, target_type: str, target_id: str) -> Row:
        return await self.store.create(
            _TABLE,
            {
                "followerId": follower_id,
                "targetType": target_type,
                "targetId": target_id,
            },
            unique=_KEY,
        )

    async def unfollow(
        self, follower_id: str, target_type: str, target_id: str
    ) -> None:
        await self.store.delete(
            _TABLE, followerId=follower_id, targetType=target_type, targetId=target_id
        )

    async def get_followers(
        self, target_type: str, target_id: str, *, limit: int = 20, offset: int = 0
    ) -> Row:
        return await self._page(
            limit, offset, targetType=target_type, targetId=target_id
        )

    async def get_following(
        self, follower_id: str, *, limit: int = 20, offset: int = 0
    ) -> Row:
        return await self._page(limit, offset, followerId=follower_id)

    async def _page(self, limit: int, offset: int, **filters: str) -> Row:
        rows = await self.store.find_many(
            _TABLE,
            order_by="createdAt",
            descending=True,
            limit=limit,
            offset=offset,
            **filters,
        )
        return {
            "data": rows,
            "total": await self.store.count(_TABLE, **filters),
            "limit": limit,
            "offset": offset,
        }

    async def is_following(
        self, follower_id: str | None, target_type: str, target_id: str
    ) -> bool:
        return bool(
            follower_id
            and await self.store.find_one(
                _TABLE,
                followerId=follower_id,
                targetType=target_type,
                targetId=target_id,
            )
        )

    async def get_followed_ids(
        self, follower_id: str | None, target_type: str, target_ids: Iterable[str]
    ) -> set[str]:
        targets = tuple(dict.fromkeys(target_ids))
        if not follower_id or not targets:
            return set()
        slots = ", ".join(f"${index}" for index in range(3, len(targets) + 3))
        rows = await self.store.database.query(
            'SELECT "targetId" FROM "follows" WHERE "followerId" = $1 AND "targetType" = $2 '
            f'AND "targetId" IN ({slots})',
            (follower_id, target_type, *targets),
        )
        return {row["targetId"] for row in rows.rows}

    async def get_follower_count(self, target_type: str, target_id: str) -> int:
        return await self.store.count(
            _TABLE, targetType=target_type, targetId=target_id
        )

    async def get_following_count(self, follower_id: str) -> int:
        return await self.store.count(_TABLE, followerId=follower_id)


class FollowRoutes:
    """Expose the follow routes with the same authenticated and public operations."""

    def __init__(self, follows: Follows, sessions: Sessions) -> None:
        self.follows = follows
        self.sessions = sessions

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route(
            "/follow/{target_type}/{target_id}",
            self.create,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route(
            "/follow/{target_type}/{target_id}",
            self.delete,
            methods=["DELETE"],
            status_code=204,
        )
        router.add_api_route(
            "/{target_type}/{target_id}/followers", self.list, methods=["GET"]
        )
        router.add_api_route("/following", self.following, methods=["GET"])
        router.add_api_route(
            "/follow/check/{target_type}/{target_id}", self.check, methods=["GET"]
        )
        return router

    async def create(
        self, request: Request, target_type: str, target_id: str
    ) -> Response:
        session = await self.sessions.authenticate(request)
        _require_target(target_type, target_id)
        with resource_operation("follow.error.createFailed", "Failed to follow"):
            return json_response(
                await self.follows.follow(session.user_id, target_type, target_id), 201
            )

    async def delete(
        self, request: Request, target_type: str, target_id: str
    ) -> Response:
        session = await self.sessions.authenticate(request)
        _require_target(target_type, target_id)
        with resource_operation("follow.error.deleteFailed", "Failed to unfollow"):
            await self.follows.unfollow(session.user_id, target_type, target_id)
        return Response(status_code=204)

    async def list(
        self, request: Request, target_type: str, target_id: str
    ) -> Response:
        _require_target(target_type, target_id)
        with resource_operation("follow.error.listFailed", "Failed to list followers"):
            return json_response(
                await self.follows.get_followers(
                    target_type, target_id, **resource_pagination(request)
                )
            )

    async def following(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        with resource_operation(
            "follow.error.followingFailed", "Failed to list following"
        ):
            return json_response(
                await self.follows.get_following(
                    session.user_id, **resource_pagination(request)
                )
            )

    async def check(
        self, request: Request, target_type: str, target_id: str
    ) -> Response:
        session = await self.sessions.authenticate(request)
        _require_target(target_type, target_id)
        with resource_operation(
            "follow.error.checkFailed", "Failed to check follow status"
        ):
            return json_response(
                {
                    "following": await self.follows.is_following(
                        session.user_id, target_type, target_id
                    )
                }
            )
