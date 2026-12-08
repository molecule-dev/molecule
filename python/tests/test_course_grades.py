"""Course storage and authenticated grade contracts on both SQL bonds."""

import asyncio
import secrets
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.http import ApiError
from molecule_api.resources.courses import (
    CourseNotFoundError,
    Courses,
    NotCourseStaffError,
    NotEnrolledError,
)
from molecule_api.resources.grades import Grades, PostGradeInput
from molecule_api.server import COURSE, GRADE, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def _identifiers(*names):
    return {name: str(uuid4()) for name in names}


async def test_course_services_match_original_database(
    resource_database, run_original_resource_database
):
    ids = _identifiers("org", "owner", "student", "missing")
    reference = await run_original_resource_database(
        "course",
        """
        const args = data.ids;
        const result = {};
        const summarize = (row, fields) => Object.fromEntries(fields.map(field => [field, row[field]]));
        try {
          const course = await provider.createCourse({org_id:args.org, created_by:args.owner, title:'Study'});
          result.draft = summarize(await provider.requireCourse(course.id), ['org_id','title','status','created_by','slug','description']);
          result.unpublished = (await provider.listCourses(args.org, {status:'published'})).total;
          await provider.updateCourse(course.id, {status:'published', description:'Syllabus'});
          result.published = (await provider.listCourses(args.org, {status:'published', limit:1})).data.map(row => row.description);
          result.owner = [await provider.isCourseStaff(args.owner, course.id),await provider.isEnrolled(args.owner,course.id)];
          const module = await provider.createModule({course_id:course.id,title:'Chapter',sort_order:1});
          const payloads = [{reading:'details'},['text',2],'plain string','true',42,true,null];
          const items = [];
          for (const [index,payload] of payloads.entries()) {
            items.push(await provider.createModuleItem({module_id:module.id,kind:'reading',sort_order:index,payload}));
          }
          const [item] = items;
          result.module = (await provider.listModules(course.id)).map(row => row.title);
          result.item = summarize(await provider.getModuleItem(item.id), ['payload','kind','sort_order']);
          result.updated = (await provider.updateModuleItem(item.id,{kind:'quiz',payload:null})).kind;
          result.items = (await provider.listModuleItems(module.id)).map(row => row.payload);
          const enrollments = await Promise.all(Array.from({length:4}, () => provider.createEnrollment({
            course_id:course.id,user_id:args.student,role:'ta',status:'invited'
          })));
          const [enrollment] = enrollments;
          result.concurrent = new Set(enrollments.map(row => row.id)).size;
          const duplicate = await provider.createEnrollment({course_id:course.id,user_id:args.student,role:'student',status:'active'});
          result.invited = [enrollment.id === duplicate.id,duplicate.role,await provider.isCourseStaff(args.student,course.id)];
          await provider.updateEnrollment(enrollment.id,{status:'active'});
          result.active = (await provider.listEnrollments(course.id,{role:'ta',status:'active'})).map(row => row.user_id);
          result.access = [await provider.isCourseStaff(args.student,course.id),await provider.isEnrolled(args.student,course.id)];
          const denied = (fn) => fn().then(() => null,error => error.name);
          result.denied = await Promise.all([
            denied(() => provider.assertCourseStaff(args.missing,course.id)),
            denied(() => provider.assertEnrolled(args.owner,course.id)),
            denied(() => provider.requireCourse(args.missing))
          ]);
          result.removed = await provider.deleteCourse(course.id);
          result.remaining = [await provider.getModule(module.id),await provider.getModuleItem(item.id),await provider.getEnrollment(args.student,course.id)];
          process.stdout.write(JSON.stringify(result));
        } finally { await pool.end(); }
        """,
        "courses.sql",
        {"ids": ids},
    )
    bonds = _bonds(resource_database)
    app = create_app(bonds, [COURSE])
    courses = bonds.require("course", as_type=Courses)
    observed = {}
    async with app.router.lifespan_context(app):
        course = await courses.create_course(
            {"org_id": ids["org"], "created_by": ids["owner"], "title": "Study"}
        )
        course_id = course["id"]
        draft = await courses.require_course(course_id)
        observed["draft"] = {field: draft[field] for field in reference["draft"]}
        observed["unpublished"] = (
            await courses.list_courses(ids["org"], status="published")
        )["total"]
        await courses.update_course(
            course_id, {"status": "published", "description": "Syllabus"}
        )
        listing = await courses.list_courses(ids["org"], status="published", limit=1)
        observed["published"] = [row["description"] for row in listing["data"]]
        observed["owner"] = [
            await courses.is_course_staff(ids["owner"], course_id),
            await courses.is_enrolled(ids["owner"], course_id),
        ]
        module = await courses.create_module(
            {"course_id": course_id, "title": "Chapter", "sort_order": 1}
        )
        module_id = module["id"]
        payloads = [
            {"reading": "details"},
            ["text", 2],
            "plain string",
            "true",
            42,
            True,
            None,
        ]
        items = [
            await courses.create_module_item(
                {
                    "module_id": module_id,
                    "kind": "reading",
                    "sort_order": index,
                    "payload": payload,
                }
            )
            for index, payload in enumerate(payloads)
        ]
        item = items[0]
        item_id = item["id"]
        observed["module"] = [
            row["title"] for row in await courses.list_modules(course_id)
        ]
        stored = await courses.get_module_item(item_id)
        observed["item"] = {field: stored[field] for field in reference["item"]}
        updated = await courses.update_module_item(
            item_id, {"kind": "quiz", "payload": None}
        )
        observed["updated"] = updated["kind"]
        observed["items"] = [
            row["payload"] for row in await courses.list_module_items(module_id)
        ]
        enrollments = await asyncio.gather(
            *(
                courses.create_enrollment(
                    {
                        "course_id": course_id,
                        "user_id": ids["student"],
                        "role": "ta",
                        "status": "invited",
                    }
                )
                for _ in range(4)
            )
        )
        enrollment = enrollments[0]
        observed["concurrent"] = len({row["id"] for row in enrollments})
        duplicate = await courses.create_enrollment(
            {
                "course_id": course_id,
                "user_id": ids["student"],
                "role": "student",
                "status": "active",
            }
        )
        observed["invited"] = [
            enrollment["id"] == duplicate["id"],
            duplicate["role"],
            await courses.is_course_staff(ids["student"], course_id),
        ]
        await courses.update_enrollment(enrollment["id"], {"status": "active"})
        observed["active"] = [
            row["user_id"]
            for row in await courses.list_enrollments(
                course_id, role="ta", status="active"
            )
        ]
        observed["access"] = [
            await courses.is_course_staff(ids["student"], course_id),
            await courses.is_enrolled(ids["student"], course_id),
        ]
        with pytest.raises(NotCourseStaffError) as denied:
            await courses.assert_course_staff(ids["missing"], course_id)
        with pytest.raises(NotEnrolledError) as unenrolled:
            await courses.assert_enrolled(ids["owner"], course_id)
        with pytest.raises(CourseNotFoundError) as missing:
            await courses.require_course(ids["missing"])
        observed["denied"] = [
            type(error.value).__name__ for error in (denied, unenrolled, missing)
        ]
        observed["removed"] = await courses.delete_course(course_id)
        observed["remaining"] = [
            await courses.get_module(module_id),
            await courses.get_module_item(item_id),
            await courses.get_enrollment(ids["student"], course_id),
        ]
    assert observed == reference


async def test_course_module_hierarchy_and_enrollment_permissions(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [COURSE])
    courses = bonds.require("course", as_type=Courses)
    ids = _identifiers("org", "other_org", "instructor", "ta", "student")
    async with app.router.lifespan_context(app):
        draft = await courses.create_course(
            {
                "org_id": ids["org"],
                "created_by": ids["instructor"],
                "title": "Study",
                "slug": "study",
            }
        )
        course_id = draft["id"]
        await courses.create_course(
            {
                "org_id": ids["other_org"],
                "created_by": ids["instructor"],
                "title": "Other",
                "slug": "study",
            }
        )
        assert draft["status"] == "draft" and draft["description"] is None
        assert await courses.require_course(course_id) == draft
        assert (await courses.list_courses(ids["org"], status="published"))[
            "total"
        ] == 0
        published = await courses.update_course(
            course_id, {"status": "published", "description": "Syllabus"}
        )
        assert (await courses.list_courses(ids["org"], status="published", limit=1))[
            "data"
        ] == [published]
        await courses.assert_course_staff(ids["instructor"], course_id)
        with pytest.raises(NotEnrolledError):
            await courses.assert_enrolled(ids["instructor"], course_id)

        enrolled = {
            "user_id": ids["student"],
            "course_id": course_id,
            "role": "student",
        }
        duplicates = await asyncio.gather(
            *(courses.create_enrollment(enrolled) for _ in range(4))
        )
        assert len({row["id"] for row in duplicates}) == 1
        student = duplicates[0]
        assert await courses.create_enrollment({**enrolled, "role": "ta"}) == student
        assert await courses.get_enrollment(ids["student"], course_id) == student
        await courses.assert_enrolled(ids["student"], course_id)
        with pytest.raises(NotCourseStaffError):
            await courses.assert_course_staff(ids["student"], course_id)
        ta = await courses.create_enrollment(
            {
                "user_id": ids["ta"],
                "course_id": course_id,
                "role": "ta",
                "status": "invited",
            }
        )
        assert not await courses.is_course_staff(ids["ta"], course_id)
        active_ta = await courses.update_enrollment(ta["id"], {"status": "active"})
        assert await courses.list_enrollments(
            course_id, role="ta", status="active"
        ) == [active_ta]
        await courses.assert_course_staff(ids["ta"], course_id)
        assert await courses.delete_enrollment(ta["id"])
        assert not await courses.is_course_staff(ids["ta"], course_id)

        second = await courses.create_module(
            {"course_id": course_id, "title": "Chapter two", "sort_order": 2}
        )
        first = await courses.create_module(
            {"course_id": course_id, "title": "Chapter one", "sort_order": 1}
        )
        assert await courses.list_modules(course_id) == [first, second]
        assert (await courses.update_module(second["id"], {"title": "Revised"}))[
            "title"
        ] == "Revised"
        assert await courses.delete_module(second["id"])
        assert await courses.get_module(second["id"]) is None
        module_id = first["id"]
        payloads = [{"prompt": "detail"}, [2, "text"], "string", 42, True, None]
        items = []
        for i, payload in enumerate(payloads):
            item = await courses.create_module_item(
                {
                    "module_id": module_id,
                    "kind": "reading",
                    "payload": payload,
                    "sort_order": i,
                }
            )
            assert (
                item["payload"] == payload
                and await courses.get_module_item(item["id"]) == item
            )
            items.append(item)
        assert [
            row["payload"] for row in await courses.list_module_items(module_id)
        ] == payloads
        edited = await courses.update_module_item(
            items[0]["id"], {"kind": "quiz", "payload": None}
        )
        assert edited["kind"] == "quiz" and edited["payload"] is None
        assert await courses.delete_module_item(items[1]["id"])
        assert await courses.get_module_item(items[1]["id"]) is None
        assert await courses.delete_course(course_id)
        assert (
            await courses.get_module(module_id) is None
            and await courses.list_module_items(module_id) == []
        )
        assert await courses.get_enrollment(ids["student"], course_id) is None
        with pytest.raises(CourseNotFoundError):
            await courses.assert_enrolled(ids["student"], course_id)


async def test_grade_parallel_write_uniqueness(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [GRADE])
    grades = bonds.require("grade", as_type=Grades)
    keys = _identifiers("enrollmentId", "assignmentId", "userId", "courseId")
    specification = PostGradeInput(**keys, scorePoints=75, maxPoints=100)
    async with app.router.lifespan_context(app):
        results = await asyncio.gather(
            *(grades.create(specification) for _ in range(4)), return_exceptions=True
        )
        assert sum(isinstance(value, dict) for value in results) == 1
        assert (
            sum(
                isinstance(value, ApiError) and value.status == 409 for value in results
            )
            == 3
        )
        with pytest.raises(ApiError) as error:
            await grades.create(
                specification.model_copy(update=_identifiers("userId", "assignmentId"))
            )
        assert error.value.key == "grade.error.invalidEnrollment"


def test_grade_admin_and_student_scoping_averages_and_transcript(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, GRADE])
    jwt = bonds.require("jwt", as_type=JwtSessionTokens)
    with TestClient(app) as client:
        tokens = []
        for name in ("grade-student", "grade-observer", "grade-instructor"):
            response = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert response.status_code == 201
            tokens.append(response.json()["accessToken"])
        client.cookies.clear()
        student, observer, admin = (
            {"Authorization": "Bearer " + token} for token in tokens
        )
        admin["Authorization"] = "Bearer " + jwt.sign(
            {**jwt.verify(tokens[2]), "permissions": ["grade:manage"]}, 300
        )
        student_id, observer_id = (jwt.verify(token)["userId"] for token in tokens[:2])
        path = "/api/grades"
        scale = {
            "name": "Custom",
            "rungs": [
                {"letter": "Pass", "minPercent": 70, "gpaPoints": 3},
                {"letter": "Honors", "minPercent": 95, "gpaPoints": 4},
            ],
        }
        body = {
            **_identifiers("enrollmentId", "assignmentId", "courseId"),
            "userId": student_id,
            "scorePoints": 100,
            "maxPoints": 100,
            "scale": scale,
            "comment": "Nice work",
        }
        assert client.get(path).status_code == 401
        assert client.post(path, headers=student, json=body).status_code == 403
        assert (
            client.post(path, headers=admin, json={**body, "maxPoints": 0}).json()[
                "errorKey"
            ]
            == "grade.error.maxPointsPositive"
        )
        created = client.post(path, headers=admin, json=body)
        assert created.status_code == 201 and created.json()["letter"] == "Honors"
        detail = path + "/" + created.json()["id"]
        assert client.get(detail, headers=observer).status_code == 403
        assert client.get(detail, headers=student).json() == created.json()
        assert (
            client.patch(detail, headers=student, json={"scorePoints": 100}).status_code
            == 403
        )
        patch = client.patch(
            detail,
            headers=admin,
            json={"scorePoints": 99, "scale": scale, "comment": None},
        )
        assert patch.status_code == 200 and patch.json()["comment"] is None
        for score, maximum, ids in (
            (85, 100, _identifiers("assignmentId")),
            (40, 50, _identifiers("assignmentId", "enrollmentId", "courseId")),
        ):
            assert (
                client.post(
                    path,
                    headers=admin,
                    json={**body, **ids, "scorePoints": score, "maxPoints": maximum},
                ).status_code
                == 201
            )
        assert (
            client.post(
                path,
                headers=admin,
                json={
                    **body,
                    **_identifiers("assignmentId", "enrollmentId"),
                    "userId": observer_id,
                },
            ).status_code
            == 201
        )
        assert (
            len(
                client.get(
                    path, headers=student, params={"userId": observer_id}
                ).json()["data"]
            )
            == 3
        )
        assert (
            len(
                client.get(path, headers=admin, params={"userId": observer_id}).json()[
                    "data"
                ]
            )
            == 1
        )
        average = f"/api/enrollments/{body['enrollmentId']}/grade-average"
        assert client.get(average, headers=observer).status_code == 403
        stats = client.get(average, headers=student).json()
        assert (
            stats["earnedPoints"],
            stats["possiblePoints"],
            stats["averagePercent"],
            stats["letter"],
            stats["gradeCount"],
        ) == (184, 200, 92, "A-", 2)
        account = f"/api/users/{student_id}"
        assert client.get(account + "/transcript", headers=observer).status_code == 403
        expected_gpa = (3.7 + 2.7) / 2
        assert client.get(account + "/gpa", headers=student).json() == {
            "userId": student_id,
            "gpa": expected_gpa,
            "courseCount": 2,
        }
        transcript = client.get(account + "/transcript", headers=admin).json()
        assert len(transcript["lines"]) == 2 and transcript["gpa"] == expected_gpa
        raw = client.get(account + "/transcript?scale=raw", headers=student).json()
        assert raw["gpa"] is None and all(
            line["letter"] is None for line in raw["lines"]
        )
        assert client.delete(detail, headers=student).status_code == 403
        assert client.delete(detail, headers=admin).status_code == 204
        assert client.get(detail, headers=student).status_code == 404


async def test_grade_routes_match_original_express(compare_mounted_resource):
    ids = _identifiers("enrollmentId", "assignmentId", "courseId")
    scale = {
        "name": "Fixture",
        "rungs": [
            {"letter": "Pass", "minPercent": 70, "gpaPoints": 3},
            {"letter": "Honors", "minPercent": 95, "gpaPoints": 4},
        ],
    }
    new_grade = {
        **ids,
        "userId": ":owner",
        "scorePoints": 100,
        "maxPoints": 100,
        "scale": scale,
        "comment": "Nice work",
    }
    grades = "/grades"
    grade = grades + "/:id"
    grades_for_student = grades + "?userId=:owner"
    enrollment = f"/enrollments/{ids['enrollmentId']}/grade-average"
    transcript = "/users/:owner/transcript"
    gpa = "/users/:owner/gpa"
    await compare_mounted_resource(
        "grade",
        None,
        "grades.sql",
        GRADE,
        [
            ["GET", grades, "none", None],
            ["POST", grades, "owner", new_grade],
            ["POST", grades, "moderator", {**new_grade, "maxPoints": 0}],
            ["POST", grades, "moderator", new_grade, "id"],
            ["POST", grades, "moderator", new_grade],
            [
                "POST",
                grades,
                "moderator",
                {**new_grade, **_identifiers("assignmentId"), "userId": ":observer"},
            ],
            ["GET", grade, "observer", None],
            ["GET", grade, "owner", None],
            ["PATCH", grade, "owner", {"scorePoints": 93}],
            ["PATCH", grade, "moderator", {"scorePoints": None, "maxPoints": None}],
            [
                "PATCH",
                grade,
                "moderator",
                {"scorePoints": 99, "scale": scale, "comment": None},
            ],
            [
                "POST",
                grades,
                "moderator",
                {**new_grade, **_identifiers("assignmentId"), "scorePoints": 85},
                "other",
            ],
            ["GET", grades_for_student, "moderator", None],
            ["GET", enrollment, "observer", None],
            ["GET", enrollment, "owner", None],
            ["GET", gpa, "owner", None],
            ["GET", transcript, "observer", None],
            ["GET", transcript, "moderator", None],
            ["GET", transcript + "?scale=raw", "owner", None],
            ["DELETE", grade, "owner", None],
            ["DELETE", grade, "moderator", None],
            ["GET", grade, "owner", None],
        ],
        same_database_engine=True,
        path_prefix="",
        administration_permission="grade:manage",
    )


async def test_grade_concurrent_original_writes_preserve_enrollment_owner(
    run_original_resource_database,
):
    base = {
        **_identifiers("enrollmentId", "assignmentId", "userId", "courseId"),
        "scorePoints": 75,
        "maxPoints": 100,
    }
    result = await run_original_resource_database(
        "grade",
        """
        async function post(body) {
          let status;
          let result;
          const res = {
            locals:{session:{userId:data.actor,isAdmin:true}},
            status(code) { status = code; return this; },
            json(value) { result = value; return this; }
          };
          await provider.requestHandlerMap.create({body}, res);
          return [status,result?.errorKey ?? null];
        }
        const assignments = await Promise.all(Array.from({length:4},()=>post(data.base)));
        const ownership = await Promise.all([
          post({...data.base, enrollmentId:data.newEnrollment}),
          post({...data.base, enrollmentId:data.newEnrollment,
                assignmentId:data.otherAssignment, userId:data.otherStudent})
        ]);
        const rows = await database.findMany('grades');
        await pool.end();
        process.stdout.write(JSON.stringify({assignments,ownership,count:rows.length}));
        """,
        "grades.sql",
        {
            "base": base,
            **_identifiers("actor", "newEnrollment", "otherAssignment", "otherStudent"),
        },
    )
    assert sorted(result["assignments"]) == [
        [201, None],
        *([[409, "grade.error.duplicate"]] * 3),
    ]
    assert sorted(result["ownership"]) == [
        [201, None],
        [400, "grade.error.invalidEnrollment"],
    ]
    assert result["count"] == 2
