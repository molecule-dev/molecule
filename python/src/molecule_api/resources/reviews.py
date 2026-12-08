"""Polymorphic reviews, rating statistics, and idempotent helpful votes."""

import json
from datetime import UTC, datetime
from math import isfinite
from typing import Annotated, Literal, TypedDict, cast

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    BeforeValidator,
    Field,
    StringConstraints,
    field_validator,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
    validation_input_type,
)
from molecule_api.js_values import js_string
from molecule_api.session import Sessions, resource_id

_REVIEWS = "reviews"
_VOTES = "review_helpful"
type ReviewSortOrder = Literal["asc", "desc"]
type ReviewSortField = Literal["createdAt", "rating", "helpful"]
Title = Annotated[str, StringConstraints(min_length=1, max_length=200)]
Body = Annotated[str, StringConstraints(min_length=1, max_length=10_000)]


def _rating(value: object) -> int:
    if type(value) is int or type(value) is float and value.is_integer():
        return int(value)
    raise ValueError("Rating must be a whole number")


Rating = Annotated[int, BeforeValidator(_rating), Field(ge=1, le=5)]


def _review_validation_errors(payload: object, *, partial: bool = False) -> list[str]:
    if not isinstance(payload, dict):
        return [
            f": Invalid input: expected object, received {validation_input_type(payload)}"
        ]
    errors = []
    if not partial or "rating" in payload:
        value = payload.get("rating")
        if type(value) not in (int, float):
            received = (
                validation_input_type(value) if "rating" in payload else "undefined"
            )
            errors.append(
                f"rating: Invalid input: expected number, received {received}"
            )
        elif type(value) is float and not isfinite(value):
            errors.append(
                f"rating: Invalid input: expected number, received {js_string(value)}"
            )
        elif type(value) is float and not value.is_integer():
            errors.append("rating: Invalid input: expected int, received number")
        elif value < 1:
            if value < -(2**53 - 1):
                errors.append(
                    "rating: Too small: expected int to be >=-9007199254740991"
                )
            errors.append("rating: Too small: expected number to be >=1")
        elif value > 5:
            if value > 2**53 - 1:
                errors.append("rating: Too big: expected int to be <=9007199254740991")
            errors.append("rating: Too big: expected number to be <=5")
    for name, limit in (("title", 200), ("body", 10_000)):
        if partial and name not in payload:
            continue
        value = payload.get(name)
        if not isinstance(value, str):
            received = validation_input_type(value) if name in payload else "undefined"
            errors.append(
                f"{name}: Invalid input: expected string, received {received}"
            )
        elif not value:
            errors.append(f"{name}: Too small: expected string to have >=1 characters")
        elif len(value) > limit:
            errors.append(
                f"{name}: Too big: expected string to have <={limit} characters"
            )
    return errors


class CreateReviewInput(BaseModel):
    rating: Rating
    title: Title
    body: Body


class UpdateReviewInput(BaseModel):
    rating: Rating | None = None
    title: Title | None = None
    body: Body | None = None

    @field_validator("*", mode="before")
    @classmethod
    def require_value(cls, value: object) -> object:
        if value is None:
            raise ValueError("An explicitly supplied review field must contain a value")
        return value


class ReviewQuery(TypedDict, total=False):
    limit: int
    offset: int
    sortBy: ReviewSortField
    sortDirection: ReviewSortOrder


class RatingStats(TypedDict):
    average: float
    count: int
    distribution: dict[int, int]


def _parent(resource_type: str, parent_id: str) -> Row:
    if (
        not resource_type
        or not parent_id
        or max(len(resource_type), len(parent_id)) > 255
    ):
        raise ApiError(
            400, "review.error.missingResource", "Resource type and ID are required"
        )
    return {"resourceType": resource_type, "resourceId": parent_id}


def _missing() -> ApiError:
    return ApiError(404, "resource.error.notFound", "Not found.")


class Reviews:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def create_review(
        self, resource_type: str, parent_id: str, user_id: str, body: CreateReviewInput
    ) -> Row:
        filters = {**_parent(resource_type, parent_id), "userId": user_id}
        key = json.dumps([resource_type, parent_id, user_id], separators=(",", ":"))
        async with self.store.transaction():
            await self.store.lock_key(f"review:create:{key}")
            if await self.store.find_one(_REVIEWS, **filters) is not None:
                raise ApiError(
                    500, "review.error.createFailed", "Failed to create review"
                )
            return await self.store.create(
                _REVIEWS, {**filters, **body.model_dump(mode="json"), "helpful": 0}
            )

    async def get_reviews_by_resource(
        self, resource_type: str, parent_id: str, options: ReviewQuery | None = None
    ) -> Row:
        filters = _parent(resource_type, parent_id)
        query = options or {}
        limit, offset = query.get("limit", 20), query.get("offset", 0)
        field, descending = (
            query.get("sortBy", "createdAt"),
            query.get("sortDirection", "desc") == "desc",
        )
        rows = await self.store.find_many(
            _REVIEWS,
            limit=limit,
            offset=offset,
            order_by=((field, descending), ("id", False)),
            **filters,
        )
        total = await self.store.count(_REVIEWS, **filters)
        return {"data": rows, "total": total, "limit": limit, "offset": offset}

    async def get_review_by_id(self, review_id: str) -> Row | None:
        identifier = resource_id(review_id)
        return (
            await self.store.find_one(_REVIEWS, id=identifier) if identifier else None
        )

    async def update_review(
        self, review_id: str, user_id: str, body: UpdateReviewInput
    ) -> Row | None:
        identifier = resource_id(review_id)
        if identifier is None:
            return None
        fields = body.model_dump(mode="json", exclude_unset=True)
        return await self.store.update(
            _REVIEWS,
            {**fields, "updatedAt": datetime.now(UTC)},
            id=identifier,
            userId=user_id,
        )

    async def delete_review(self, review_id: str, user_id: str) -> bool:
        identifier = resource_id(review_id)
        return bool(
            identifier
            and await self.store.delete(_REVIEWS, id=identifier, userId=user_id)
        )

    async def get_average_rating(
        self, resource_type: str, parent_id: str
    ) -> RatingStats:
        _parent(resource_type, parent_id)
        response = await self.store.database.query(
            'SELECT "rating", count(*) AS "count" FROM "reviews" WHERE "resourceType" = $1 AND "resourceId" = $2 GROUP BY "rating"',
            (resource_type, parent_id),
        )
        distribution = dict.fromkeys(range(1, 6), 0)
        for row in response.rows:
            distribution[int(row["rating"])] = int(row["count"])
        count = sum(distribution.values())
        total = sum(rating * quantity for rating, quantity in distribution.items())
        average = ((total * 20 + count) // (2 * count)) / 10 if count else 0
        return {"average": average, "count": count, "distribution": distribution}

    async def mark_helpful(self, review_id: str, user_id: str) -> None:
        identifier = resource_id(review_id)
        if identifier is None:
            return
        async with self.store.transaction():
            existing = await self.store.find_one_for_update(_REVIEWS, id=identifier)
            if existing is None:
                return
            voter = {"reviewId": identifier, "userId": user_id}
            if await self.store.find_one(_VOTES, **voter) is not None:
                return
            await self.store.create(_VOTES, voter)
            await self.store.update(
                _REVIEWS, {"helpful": existing["helpful"] + 1}, id=identifier
            )


class ReviewRoutes:
    def __init__(self, reviews: Reviews, sessions: Sessions) -> None:
        self.reviews, self.sessions = reviews, sessions

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route(
            "/{resourceType}/{resourceId}/reviews",
            self.create,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route(
            "/{resourceType}/{resourceId}/reviews", self.list, methods=["GET"]
        )
        router.add_api_route(
            "/{resourceType}/{resourceId}/reviews/rating", self.rating, methods=["GET"]
        )
        router.add_api_route("/reviews/{reviewId}", self.read, methods=["GET"])
        router.add_api_route("/reviews/{reviewId}", self.update, methods=["PUT"])
        router.add_api_route(
            "/reviews/{reviewId}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route(
            "/reviews/{reviewId}/helpful",
            self.helpful,
            methods=["POST"],
            status_code=204,
        )
        return router

    async def create(
        self, request: Request, resourceType: str, resourceId: str
    ) -> Response:
        session = await self.sessions.authenticate(request)
        body = await parse_resource_input(
            request,
            CreateReviewInput,
            validation_key="review.error.validationFailed",
            message="Invalid review data",
            report_fields=_review_validation_errors,
        )
        return json_response(
            await self.reviews.create_review(
                resourceType, resourceId, session.user_id, body
            ),
            201,
        )

    async def list(
        self, request: Request, resourceType: str, resourceId: str
    ) -> Response:
        page = resource_pagination(request, max_limit=500)
        options: ReviewQuery = {"limit": page["limit"], "offset": page["offset"]}
        sort_by = request.query_params.get("sortBy")
        if sort_by in ("createdAt", "rating", "helpful"):
            options["sortBy"] = cast(ReviewSortField, sort_by)
        direction = request.query_params.get("sortDirection")
        if direction in ("asc", "desc"):
            options["sortDirection"] = cast(ReviewSortOrder, direction)
        return json_response(
            await self.reviews.get_reviews_by_resource(
                resourceType, resourceId, options
            )
        )

    async def rating(self, resourceType: str, resourceId: str) -> Response:
        return json_response(
            await self.reviews.get_average_rating(resourceType, resourceId)
        )

    async def read(self, reviewId: str) -> Response:
        row = await self.reviews.get_review_by_id(reviewId)
        if row is None:
            raise _missing()
        return json_response(row)

    async def update(self, request: Request, reviewId: str) -> Response:
        session = await self.sessions.authenticate(request)
        body = await parse_resource_input(
            request,
            UpdateReviewInput,
            validation_key="review.error.validationFailed",
            message="Invalid review data",
            report_fields=lambda payload: _review_validation_errors(
                payload, partial=True
            ),
        )
        row = await self.reviews.update_review(reviewId, session.user_id, body)
        if row is None:
            raise _missing()
        return json_response(row)

    async def delete(self, request: Request, reviewId: str) -> Response:
        session = await self.sessions.authenticate(request)
        if not await self.reviews.delete_review(reviewId, session.user_id):
            raise _missing()
        return Response(status_code=204)

    async def helpful(self, request: Request, reviewId: str) -> Response:
        session = await self.sessions.authenticate(request)
        await self.reviews.mark_helpful(reviewId, session.user_id)
        return Response(status_code=204)
