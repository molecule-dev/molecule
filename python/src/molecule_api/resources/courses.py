"""Course, module, content, and enrollment services for application-owned routes."""

import json
from typing import Literal, NotRequired, TypedDict

from pydantic import JsonValue

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError
from molecule_api.session import resource_id

COURSES_TABLE = "courses"
COURSE_MODULES_TABLE = "course_modules"
COURSE_MODULE_ITEMS_TABLE = "course_module_items"
COURSE_ENROLLMENTS_TABLE = "course_enrollments"

type CourseStatus = Literal["draft", "published", "archived"]
type EnrollmentRole = Literal["student", "instructor", "ta", "observer"]
type EnrollmentStatus = Literal["active", "invited", "completed", "dropped"]
type ModuleItemKind = Literal["video", "reading", "quiz", "assignment"]


class CreateCourseInput(TypedDict):
    org_id: str
    created_by: str
    title: str
    status: NotRequired[CourseStatus]
    description: NotRequired[str | None]
    slug: NotRequired[str | None]


class UpdateCourseInput(TypedDict, total=False):
    title: str
    status: CourseStatus
    description: str | None
    slug: str | None


class CreateModuleInput(TypedDict):
    course_id: str
    title: str
    sort_order: int


class UpdateModuleInput(TypedDict, total=False):
    title: str
    sort_order: int


class CreateModuleItemInput(TypedDict):
    module_id: str
    kind: ModuleItemKind
    payload: JsonValue
    sort_order: int


class UpdateModuleItemInput(TypedDict, total=False):
    kind: ModuleItemKind
    payload: JsonValue
    sort_order: int


class CreateEnrollmentInput(TypedDict):
    user_id: str
    course_id: str
    role: EnrollmentRole
    status: NotRequired[EnrollmentStatus]


class UpdateEnrollmentInput(TypedDict, total=False):
    role: EnrollmentRole
    status: EnrollmentStatus


class CourseNotFoundError(ApiError):
    def __init__(self, course_id: str) -> None:
        self.course_id = course_id
        super().__init__(
            404, "resourceCourse.error.courseNotFound", f"Course not found: {course_id}"
        )


class NotCourseStaffError(ApiError):
    def __init__(self, user_id: str, course_id: str) -> None:
        self.user_id, self.course_id = user_id, course_id
        super().__init__(
            403,
            "resourceCourse.error.notCourseStaff",
            f"User {user_id} is not staff for course {course_id}",
        )


class NotEnrolledError(ApiError):
    def __init__(self, user_id: str, course_id: str) -> None:
        self.user_id, self.course_id = user_id, course_id
        super().__init__(
            403,
            "resourceCourse.error.notEnrolled",
            f"User {user_id} is not enrolled in course {course_id}",
        )


def _required_id(value: str) -> str:
    identifier = resource_id(value)
    if identifier is None:
        raise ValueError("Expected a valid UUID")
    return identifier


class Courses:
    """Compose the course data service with the application's SQL bond."""

    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"
        self._postgresql = getattr(store.database, "provider", None) == "postgresql"

    async def _get(self, table: str, value: str) -> Row | None:
        identifier = resource_id(value)
        return await self.store.find_one(table, id=identifier) if identifier else None

    async def _update(self, table: str, value: str, patch: Row) -> Row | None:
        identifier = resource_id(value)
        return (
            await self.store.update(table, patch, id=identifier) if identifier else None
        )

    async def _delete(self, table: str, value: str) -> bool:
        identifier = resource_id(value)
        return bool(identifier and await self.store.delete(table, id=identifier))

    async def create_course(self, data: CreateCourseInput) -> Row:
        return await self.store.create(
            COURSES_TABLE,
            {
                **data,
                "org_id": _required_id(data["org_id"]),
                "created_by": _required_id(data["created_by"]),
            },
        )

    async def get_course(self, course_id: str) -> Row | None:
        return await self._get(COURSES_TABLE, course_id)

    async def require_course(self, course_id: str) -> Row:
        course = await self.get_course(course_id)
        if course is None:
            raise CourseNotFoundError(course_id)
        return course

    async def update_course(
        self, course_id: str, patch: UpdateCourseInput
    ) -> Row | None:
        return await self._update(COURSES_TABLE, course_id, dict(patch))

    async def delete_course(self, course_id: str) -> bool:
        return await self._delete(COURSES_TABLE, course_id)

    async def list_courses(
        self,
        org_id: str,
        *,
        limit: int = 20,
        offset: int = 0,
        status: CourseStatus | None = None,
    ) -> Row:
        organization = resource_id(org_id)
        filters: Row = {"org_id": organization}
        if status is not None:
            filters["status"] = status
        rows = await self.store.find_many(
            COURSES_TABLE,
            limit=limit,
            offset=offset,
            order_by=(("created_at", True), ("id", False)),
            **filters,
        )
        total = await self.store.count(COURSES_TABLE, **filters)
        return {"data": rows, "total": total, "limit": limit, "offset": offset}

    async def create_module(self, data: CreateModuleInput) -> Row:
        return await self.store.create(
            COURSE_MODULES_TABLE, {**data, "course_id": _required_id(data["course_id"])}
        )

    async def get_module(self, module_id: str) -> Row | None:
        return await self._get(COURSE_MODULES_TABLE, module_id)

    async def update_module(
        self, module_id: str, patch: UpdateModuleInput
    ) -> Row | None:
        return await self._update(COURSE_MODULES_TABLE, module_id, dict(patch))

    async def delete_module(self, module_id: str) -> bool:
        return await self._delete(COURSE_MODULES_TABLE, module_id)

    async def list_modules(self, course_id: str) -> list[Row]:
        return await self.store.find_many(
            COURSE_MODULES_TABLE,
            course_id=resource_id(course_id),
            order_by=("sort_order", "id"),
            limit=None,
        )

    def _item(self, row: Row) -> Row:
        payload = row["payload"]
        # SQLite's JSONB declaration gives the column numeric affinity.
        if self._sqlite and isinstance(payload, str):
            return {**row, "payload": json.loads(payload)}
        return row

    async def create_module_item(self, data: CreateModuleItemInput) -> Row:
        module_id = _required_id(data["module_id"])
        payload = data["payload"]
        if self._postgresql and payload is None:
            result = await self.store.database.query(
                "INSERT INTO course_module_items (module_id, kind, payload, sort_order) VALUES ($1, $2, 'null'::jsonb, $3) RETURNING *",
                (module_id, data["kind"], data["sort_order"]),
            )
            return result.rows[0]
        return self._item(
            await self.store.create(
                COURSE_MODULE_ITEMS_TABLE,
                {
                    **data,
                    "module_id": module_id,
                    "payload": json.dumps(payload, allow_nan=False)
                    if self._sqlite
                    else payload,
                },
            )
        )

    async def get_module_item(self, item_id: str) -> Row | None:
        row = await self._get(COURSE_MODULE_ITEMS_TABLE, item_id)
        return self._item(row) if row is not None else None

    async def update_module_item(
        self, item_id: str, patch: UpdateModuleItemInput
    ) -> Row | None:
        identifier = resource_id(item_id)
        if identifier is None:
            return None
        fields = dict(patch)
        if self._postgresql and "payload" in patch and patch["payload"] is None:
            del fields["payload"]
            async with self.store.transaction():
                result = await self.store.database.query(
                    "UPDATE course_module_items SET payload = 'null'::jsonb WHERE id = $1 RETURNING *",
                    (identifier,),
                )
                if not result.rows:
                    return None
                return (
                    await self._update(COURSE_MODULE_ITEMS_TABLE, identifier, fields)
                    if fields
                    else result.rows[0]
                )
        if self._sqlite and "payload" in patch:
            fields["payload"] = json.dumps(patch["payload"], allow_nan=False)
        row = await self._update(COURSE_MODULE_ITEMS_TABLE, identifier, fields)
        return self._item(row) if row is not None else None

    async def delete_module_item(self, item_id: str) -> bool:
        return await self._delete(COURSE_MODULE_ITEMS_TABLE, item_id)

    async def list_module_items(self, module_id: str) -> list[Row]:
        rows = await self.store.find_many(
            COURSE_MODULE_ITEMS_TABLE,
            module_id=resource_id(module_id),
            order_by=("sort_order", "id"),
            limit=None,
        )
        return [self._item(row) for row in rows]

    async def create_enrollment(self, data: CreateEnrollmentInput) -> Row:
        return await self.store.create(
            COURSE_ENROLLMENTS_TABLE,
            {
                **data,
                "user_id": _required_id(data["user_id"]),
                "course_id": _required_id(data["course_id"]),
            },
            unique=("user_id", "course_id"),
        )

    async def update_enrollment(
        self, enrollment_id: str, patch: UpdateEnrollmentInput
    ) -> Row | None:
        return await self._update(COURSE_ENROLLMENTS_TABLE, enrollment_id, dict(patch))

    async def delete_enrollment(self, enrollment_id: str) -> bool:
        return await self._delete(COURSE_ENROLLMENTS_TABLE, enrollment_id)

    async def get_enrollment(self, user_id: str, course_id: str) -> Row | None:
        return await self.store.find_one(
            COURSE_ENROLLMENTS_TABLE,
            user_id=resource_id(user_id),
            course_id=resource_id(course_id),
        )

    async def list_enrollments(
        self,
        course_id: str,
        *,
        role: EnrollmentRole | None = None,
        status: EnrollmentStatus | None = None,
    ) -> list[Row]:
        filters: Row = {"course_id": resource_id(course_id)}
        if role is not None:
            filters["role"] = role
        if status is not None:
            filters["status"] = status
        return await self.store.find_many(
            COURSE_ENROLLMENTS_TABLE,
            **filters,
            limit=None,
            order_by=("enrolled_at", "id"),
        )

    async def is_course_staff(self, user_id: str, course_id: str) -> bool:
        course = await self.get_course(course_id)
        if course is None:
            return False
        if course["created_by"] == resource_id(user_id):
            return True
        enrollment = await self.get_enrollment(user_id, course_id)
        return bool(
            enrollment
            and enrollment["role"] in {"instructor", "ta"}
            and enrollment["status"] == "active"
        )

    async def is_enrolled(self, user_id: str, course_id: str) -> bool:
        enrollment = await self.get_enrollment(user_id, course_id)
        return bool(enrollment and enrollment["status"] == "active")

    async def assert_course_staff(self, user_id: str, course_id: str) -> None:
        await self.require_course(course_id)
        if not await self.is_course_staff(user_id, course_id):
            raise NotCourseStaffError(user_id, course_id)

    async def assert_enrolled(self, user_id: str, course_id: str) -> None:
        await self.require_course(course_id)
        if not await self.is_enrolled(user_id, course_id):
            raise NotEnrolledError(user_id, course_id)
