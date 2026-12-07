"""Private grade records, letter scales, course averages, and transcripts."""

import re
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Annotated, TypedDict

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    Field,
    StringConstraints,
    ValidationError,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.permissions import Permissions
from molecule_api.resources.access import can_manage
from molecule_api.session import Session, Sessions, resource_id

_TABLE = "grades"
_FOREIGN_KEYS = ("enrollmentId", "assignmentId", "userId", "courseId")
Number = Annotated[float, Field(strict=True, allow_inf_nan=False)]
Letter = Annotated[str, StringConstraints(max_length=8)]


def _id(value: str) -> str:
    identifier = resource_id(value.strip())
    if identifier is None:
        raise ValueError("Expected a valid UUID")
    return identifier


RecordID = Annotated[str, AfterValidator(_id)]


class GradeScaleRung(BaseModel):
    letter: Letter
    minPercent: Number
    gpaPoints: Number


class GradeScale(BaseModel):
    name: str
    rungs: list[GradeScaleRung]


DEFAULT_GRADE_SCALE = GradeScale(
    name="US 4.0 plus/minus",
    rungs=[
        GradeScaleRung(letter=letter, minPercent=threshold, gpaPoints=gpa)
        for letter, threshold, gpa in (
            ("A", 93, 4.0),
            ("A-", 90, 3.7),
            ("B+", 87, 3.3),
            ("B", 83, 3.0),
            ("B-", 80, 2.7),
            ("C+", 77, 2.3),
            ("C", 73, 2.0),
            ("C-", 70, 1.7),
            ("D+", 67, 1.3),
            ("D", 60, 1.0),
            ("F", 0, 0.0),
        )
    ],
)


class UpdateGradeInput(BaseModel):
    scorePoints: Number | None = None
    maxPoints: Number | None = None
    comment: str | None = None
    scale: GradeScale | None = None


class PostGradeInput(UpdateGradeInput):
    enrollmentId: RecordID
    assignmentId: RecordID
    userId: RecordID
    courseId: RecordID
    scorePoints: Number
    maxPoints: Number


class GradeBucket(TypedDict):
    earnedPoints: float
    possiblePoints: float
    gradeCount: int


def _error(status: int, key: str, message: str) -> ApiError:
    return ApiError(status, f"grade.error.{key}", message)


def to_percent(score_points: float, max_points: float) -> float | None:
    return score_points / max_points * 100 if max_points > 0 else None


def resolve_rung(percent: float, scale: GradeScale) -> GradeScaleRung | None:
    return max(
        (rung for rung in scale.rungs if percent >= rung.minPercent),
        key=lambda rung: rung.minPercent,
        default=None,
    )


def resolve_letter(percent: float, scale: GradeScale) -> str | None:
    rung = resolve_rung(percent, scale)
    return rung.letter if rung else None


def bucket_by_key(
    grades: list[Row], key_of: Callable[[Row], str]
) -> dict[str, GradeBucket]:
    buckets: dict[str, GradeBucket] = {}
    for grade in grades:
        bucket = buckets.setdefault(
            key_of(grade), {"earnedPoints": 0.0, "possiblePoints": 0.0, "gradeCount": 0}
        )
        bucket["earnedPoints"] += grade["scorePoints"]
        bucket["possiblePoints"] += grade["maxPoints"]
        bucket["gradeCount"] += 1
    return buckets


def _validate_points(score: float, maximum: float) -> None:
    if maximum <= 0:
        raise _error(400, "maxPointsPositive", "maxPoints must be greater than zero")
    if not 0 <= score <= maximum:
        raise _error(
            400, "scoreOutOfRange", "scorePoints must be between 0 and maxPoints"
        )


def _grade_letter(score: float, maximum: float, scale: GradeScale | None) -> str | None:
    percent = to_percent(score, maximum)
    return resolve_letter(percent, scale) if percent is not None and scale else None


def _page_value(raw: str | None, default: int, maximum: int) -> int:
    match = re.match(r"[+-]?[0-9]+", (raw or "").lstrip())
    return min(maximum, max(1, (int(match[0][:22]) or default) if match else default))


async def _parse[T: UpdateGradeInput](request: Request, model: type[T]) -> T:
    try:
        return model.model_validate_json(await request.body())
    except ValidationError as error:
        fields = {
            item["loc"][0] for item in error.errors(include_input=False) if item["loc"]
        }
        if fields.intersection(_FOREIGN_KEYS):
            raise _error(
                400,
                "foreignKeysRequired",
                "enrollmentId, assignmentId, userId, and courseId are required",
            ) from error
        if fields.intersection({"scorePoints", "maxPoints"}):
            raise _error(
                400, "scoreNumeric", "scorePoints and maxPoints must be numbers"
            ) from error
        raise _error(400, "invalidInput", "Invalid grade payload") from error


class Grades:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def _row(self, grade_id: str, *, lock: bool = False) -> Row:
        identifier = resource_id(grade_id)
        read = self.store.find_one_for_update if lock else self.store.find_one
        row = await read(_TABLE, id=identifier) if identifier else None
        if row is None:
            raise _error(404, "notFound", "Grade not found")
        return row

    async def list_grades(self, filters: Row, page: int, per_page: int) -> Row:
        rows = await self.store.find_many(
            _TABLE,
            limit=per_page,
            offset=(page - 1) * per_page,
            order_by=(("postedAt", True), ("id", False)),
            **filters,
        )
        return {"data": rows, "page": page, "perPage": per_page}

    async def read(self, grade_id: str) -> Row:
        return await self._row(grade_id)

    async def create(self, body: PostGradeInput) -> Row:
        _validate_points(body.scorePoints, body.maxPoints)
        async with self.store.transaction():
            await self.store.lock_key(f"grades:{body.enrollmentId}")
            enrollment = await self.store.find_one(
                _TABLE, enrollmentId=body.enrollmentId
            )
            if enrollment and (
                enrollment["userId"] != body.userId
                or enrollment["courseId"] != body.courseId
            ):
                raise _error(
                    400,
                    "invalidEnrollment",
                    "Enrollment is already associated with a different student or course",
                )
            duplicate = await self.store.find_one(
                _TABLE, enrollmentId=body.enrollmentId, assignmentId=body.assignmentId
            )
            if duplicate:
                raise _error(
                    409,
                    "duplicate",
                    "This assignment already has a grade for the enrollment",
                )
            return await self.store.create(
                _TABLE,
                {
                    **body.model_dump(exclude={"scale"}),
                    "letter": _grade_letter(
                        body.scorePoints, body.maxPoints, body.scale
                    ),
                    "postedAt": datetime.now(UTC),
                },
            )

    async def update(self, grade_id: str, body: UpdateGradeInput) -> Row:
        async with self.store.transaction():
            row = await self._row(grade_id, lock=True)
            score = (
                body.scorePoints if body.scorePoints is not None else row["scorePoints"]
            )
            maximum = body.maxPoints if body.maxPoints is not None else row["maxPoints"]
            _validate_points(score, maximum)
            changes = body.model_dump(exclude={"scale"}, exclude_unset=True)
            for key in ("scorePoints", "maxPoints"):
                if changes.get(key) is None:
                    changes.pop(key, None)
            if body.scale is not None:
                changes["letter"] = _grade_letter(score, maximum, body.scale)
            changes["updatedAt"] = datetime.now(UTC)
            result = await self.store.update(_TABLE, changes, id=row["id"])
        assert result is not None
        return result

    async def delete(self, grade_id: str) -> None:
        identifier = resource_id(grade_id)
        if not identifier or not await self.store.delete(_TABLE, id=identifier):
            raise _error(404, "notFound", "Grade not found")

    async def get_course_average(
        self,
        enrollment_id: str,
        scale: GradeScale | None = None,
        *,
        user_id: str | None = None,
    ) -> Row | None:
        identifier = resource_id(enrollment_id)
        if identifier is None:
            return None
        filters: Row = {"enrollmentId": identifier}
        if user_id is not None:
            filters["userId"] = resource_id(user_id)
        grades = await self.store.find_many(_TABLE, limit=None, **filters)
        if not grades:
            return None
        first = grades[0]
        bucket = bucket_by_key(grades, lambda row: row["enrollmentId"])[identifier]
        return {
            "enrollmentId": identifier,
            "userId": first["userId"],
            "courseId": first["courseId"],
            **bucket,
            "averagePercent": to_percent(
                bucket["earnedPoints"], bucket["possiblePoints"]
            ),
            "letter": _grade_letter(
                bucket["earnedPoints"], bucket["possiblePoints"], scale
            ),
        }

    async def _transcript(
        self, user_id: str, scale: GradeScale | None
    ) -> tuple[list[Row], list[float]]:
        grades = await self.store.find_many(
            _TABLE,
            userId=resource_id(user_id),
            limit=None,
            order_by=("postedAt", "id"),
        )
        enrollments: dict[str, str] = {}
        for grade in grades:
            enrollments.setdefault(grade["courseId"], grade["enrollmentId"])
        lines, points = [], []
        for course, bucket in bucket_by_key(
            grades, lambda row: row["courseId"]
        ).items():
            percent = to_percent(bucket["earnedPoints"], bucket["possiblePoints"])
            rung = (
                resolve_rung(percent, scale) if percent is not None and scale else None
            )
            lines.append(
                {
                    "courseId": course,
                    "enrollmentId": enrollments[course],
                    "averagePercent": percent,
                    "letter": rung.letter if rung else None,
                    "gradeCount": bucket["gradeCount"],
                }
            )
            if rung:
                points.append(rung.gpaPoints)
        return lines, points

    async def get_gpa(
        self, user_id: str, scale: GradeScale = DEFAULT_GRADE_SCALE
    ) -> Row | None:
        _, points = await self._transcript(user_id, scale)
        return (
            {
                "userId": user_id,
                "gpa": sum(points) / len(points),
                "courseCount": len(points),
            }
            if points
            else None
        )

    async def get_transcript(
        self, user_id: str, scale: GradeScale | None = None
    ) -> Row | None:
        lines, points = await self._transcript(user_id, scale)
        return (
            {
                "userId": user_id,
                "lines": lines,
                "gpa": sum(points) / len(points) if points else None,
            }
            if lines
            else None
        )


class GradeRoutes:
    def __init__(
        self, grades: Grades, sessions: Sessions, permissions: Permissions
    ) -> None:
        self.grades, self.sessions, self.permissions = grades, sessions, permissions

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/grades", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/grades", self.list, methods=["GET"])
        router.add_api_route("/grades/{id}", self.read, methods=["GET"])
        router.add_api_route("/grades/{id}", self.update, methods=["PATCH"])
        router.add_api_route(
            "/grades/{id}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route(
            "/enrollments/{enrollmentId}/grade-average", self.average, methods=["GET"]
        )
        router.add_api_route("/users/{userId}/gpa", self.gpa, methods=["GET"])
        router.add_api_route(
            "/users/{userId}/transcript", self.transcript, methods=["GET"]
        )
        return router

    async def _session(self, request: Request, *, admin: bool = False) -> Session:
        session = await self.sessions.authenticate(request)
        if admin and not await can_manage(session, self.permissions, "grade"):
            raise _error(403, "forbidden", "Access denied")
        return session

    async def _require_view(self, request: Request, owner: str) -> None:
        session = await self._session(request)
        if session.user_id != owner and not await can_manage(
            session, self.permissions, "grade"
        ):
            raise _error(403, "forbidden", "Access denied")

    async def list(self, request: Request) -> Response:
        session = await self._session(request)
        query = request.query_params
        filters: Row = {
            key: resource_id(value)
            for key in _FOREIGN_KEYS
            if (value := query.get(key))
        }
        if not await can_manage(session, self.permissions, "grade"):
            filters["userId"] = resource_id(session.user_id)
        page = _page_value(query.get("page"), 1, 2**31 - 1)
        per_page = _page_value(query.get("perPage"), 20, 100)
        return json_response(await self.grades.list_grades(filters, page, per_page))

    async def read(self, request: Request, id: str) -> Response:
        session = await self._session(request)
        row = await self.grades.read(id)
        if row["userId"] != session.user_id and not await can_manage(
            session, self.permissions, "grade"
        ):
            raise _error(403, "forbidden", "Access denied")
        return json_response(row)

    async def create(self, request: Request) -> Response:
        await self._session(request, admin=True)
        return json_response(
            await self.grades.create(await _parse(request, PostGradeInput)), 201
        )

    async def update(self, request: Request, id: str) -> Response:
        await self._session(request, admin=True)
        return json_response(
            await self.grades.update(id, await _parse(request, UpdateGradeInput))
        )

    async def delete(self, request: Request, id: str) -> Response:
        await self._session(request, admin=True)
        await self.grades.delete(id)
        return Response(status_code=204)

    async def average(self, request: Request, enrollmentId: str) -> Response:
        session = await self._session(request)
        scale = (
            None if request.query_params.get("scale") == "raw" else DEFAULT_GRADE_SCALE
        )
        admin = await can_manage(session, self.permissions, "grade")
        average = await self.grades.get_course_average(
            enrollmentId, scale, user_id=None if admin else session.user_id
        )
        if average is None:
            if (
                not admin
                and await self.grades.get_course_average(enrollmentId) is not None
            ):
                raise _error(403, "forbidden", "Access denied")
            raise _error(404, "noGrades", "No grades found")
        return json_response(average)

    async def gpa(self, request: Request, userId: str) -> Response:
        await self._require_view(request, userId)
        result = await self.grades.get_gpa(userId)
        if result is None:
            raise _error(404, "noGrades", "No grades found")
        return json_response(result)

    async def transcript(self, request: Request, userId: str) -> Response:
        await self._require_view(request, userId)
        scale = (
            None if request.query_params.get("scale") == "raw" else DEFAULT_GRADE_SCALE
        )
        result = await self.grades.get_transcript(userId, scale)
        if result is None:
            raise _error(404, "noGrades", "No grades found")
        return json_response(result)
