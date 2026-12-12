use std::sync::Arc;

use molecule_api::database::ErrorKind;
use molecule_api_course::{
    CourseStatus, Courses, CreateCourse, CreateEnrollment, CreateModule, CreateModuleItem,
    EnrollmentRole, EnrollmentStatus, ListCourses, ListEnrollments, ModuleItemKind, UpdateCourse,
    UpdateEnrollment, UpdateModule, UpdateModuleItem,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test]
async fn sqlite_course_hierarchy_and_access() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Courses::open(Arc::new(database)).await.unwrap()).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_course_hierarchy_and_access() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated course database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database = Postgres::open(&address, FailureReporter::default())
        .await
        .unwrap();
    contract(Courses::open(Arc::new(database)).await.unwrap()).await;
}

async fn contract(courses: Courses) {
    let org = Uuid::new_v4();
    let other_org = Uuid::new_v4();
    let lead = Uuid::new_v4();
    let student = Uuid::new_v4();
    let aide = Uuid::new_v4();
    let observer = Uuid::new_v4();

    let draft = course(org, lead);
    let created = courses.create_course(draft.clone()).await.unwrap();
    assert_eq!(created.status, CourseStatus::Draft);
    assert_eq!(created.created_at, created.updated_at);
    assert!(created.created_at.ends_with('Z'));
    assert_eq!(
        courses
            .create_course(draft.clone())
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::UniqueViolation
    );
    let other = courses
        .create_course(CreateCourse {
            org_id: other_org,
            ..draft
        })
        .await
        .unwrap();
    assert_ne!(created.id, other.id);

    let update: UpdateCourse =
        serde_json::from_value(json!({"description":null,"status":"published"})).unwrap();
    let published = courses
        .update_course(created.id, update)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(published.status, CourseStatus::Published);
    assert!(published.description.is_none());
    assert_eq!(published.slug, created.slug);
    let filtered = courses
        .list_courses(
            org,
            ListCourses {
                status: Some(CourseStatus::Published),
                ..ListCourses::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        (filtered.total, filtered.limit.get(), filtered.offset),
        (1, 20, 0)
    );
    assert_eq!(filtered.data, [published]);
    assert!(
        courses
            .list_courses(
                other_org,
                ListCourses {
                    status: Some(CourseStatus::Published),
                    ..ListCourses::default()
                }
            )
            .await
            .unwrap()
            .data
            .is_empty()
    );

    let later = courses
        .create_module(CreateModule {
            course_id: created.id,
            title: "Rust next".into(),
            sort_order: 9,
        })
        .await
        .unwrap();
    let earlier = courses
        .create_module(CreateModule {
            course_id: created.id,
            title: "Rust start".into(),
            sort_order: -1,
        })
        .await
        .unwrap();
    assert_eq!(
        courses.list_modules(created.id).await.unwrap(),
        [earlier.clone(), later.clone()]
    );
    let moved = courses
        .update_module(
            later.id,
            UpdateModule {
                sort_order: Some(-2),
                ..UpdateModule::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(courses.list_modules(created.id).await.unwrap()[0], moved);
    let item = courses
        .create_module_item(CreateModuleItem {
            module_id: earlier.id,
            payload: json!({"fixture":"rust-reading"}),
            kind: ModuleItemKind::Reading,
            sort_order: 3,
        })
        .await
        .unwrap();
    let update: UpdateModuleItem =
        serde_json::from_value(json!({"payload":null,"kind":"quiz"})).unwrap();
    let changed = courses
        .update_module_item(item.id, update)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(changed.kind, ModuleItemKind::Quiz);
    assert_eq!(changed.payload, Value::Null);
    assert_eq!(
        courses.get_module_item(item.id).await.unwrap(),
        Some(changed.clone())
    );
    assert_eq!(
        courses.list_module_items(earlier.id).await.unwrap(),
        [changed]
    );
    let disposable = courses
        .create_module_item(CreateModuleItem {
            module_id: earlier.id,
            kind: ModuleItemKind::Assignment,
            payload: json!(["rust-practice"]),
            sort_order: 0,
        })
        .await
        .unwrap();
    assert!(courses.delete_module_item(disposable.id).await.unwrap());
    assert!(!courses.delete_module_item(disposable.id).await.unwrap());

    let member = CreateEnrollment {
        user_id: student,
        course_id: created.id,
        role: EnrollmentRole::Student,
        status: EnrollmentStatus::Active,
    };
    let (first, second) = tokio::join!(
        courses.create_enrollment(member.clone()),
        courses.create_enrollment(member.clone())
    );
    let first = first.unwrap();
    assert_eq!(first, second.unwrap());
    let retry = courses
        .create_enrollment(CreateEnrollment {
            role: EnrollmentRole::Instructor,
            status: EnrollmentStatus::Dropped,
            ..member.clone()
        })
        .await
        .unwrap();
    assert_eq!(retry, first);
    let invited = courses
        .create_enrollment(CreateEnrollment {
            user_id: aide,
            role: EnrollmentRole::Ta,
            status: EnrollmentStatus::Invited,
            ..member.clone()
        })
        .await
        .unwrap();
    courses
        .create_enrollment(CreateEnrollment {
            user_id: observer,
            role: EnrollmentRole::Observer,
            ..member
        })
        .await
        .unwrap();
    assert!(courses.is_course_staff(lead, created.id).await.unwrap());
    assert!(courses.is_enrolled(student, created.id).await.unwrap());
    assert!(courses.is_enrolled(observer, created.id).await.unwrap());
    assert!(!courses.is_course_staff(student, created.id).await.unwrap());
    assert_eq!(
        courses
            .assert_enrolled(aide, created.id)
            .await
            .unwrap_err()
            .error_key(),
        "resourceCourse.error.notEnrolled"
    );
    assert_eq!(
        courses
            .assert_course_staff(aide, created.id)
            .await
            .unwrap_err()
            .error_key(),
        "resourceCourse.error.notCourseStaff"
    );
    let active = courses
        .update_enrollment(
            invited.id,
            UpdateEnrollment {
                status: Some(EnrollmentStatus::Active),
                ..UpdateEnrollment::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    courses.assert_course_staff(aide, created.id).await.unwrap();
    assert_eq!(
        courses
            .list_enrollments(
                created.id,
                ListEnrollments {
                    role: Some(EnrollmentRole::Ta),
                    status: Some(EnrollmentStatus::Active)
                }
            )
            .await
            .unwrap(),
        [active]
    );
    assert_eq!(
        courses
            .list_enrollments(created.id, ListEnrollments::default())
            .await
            .unwrap()
            .len(),
        3
    );
    assert!(courses.delete_enrollment(first.id).await.unwrap());
    assert!(!courses.delete_enrollment(first.id).await.unwrap());
    assert!(!courses.is_enrolled(student, created.id).await.unwrap());

    assert!(courses.delete_module(earlier.id).await.unwrap());
    assert!(courses.get_module_item(item.id).await.unwrap().is_none());
    assert!(courses.delete_course(created.id).await.unwrap());
    assert!(courses.get_module(later.id).await.unwrap().is_none());
    assert!(
        courses
            .get_enrollment(aide, created.id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        courses
            .assert_enrolled(student, created.id)
            .await
            .unwrap_err()
            .error_key(),
        "resourceCourse.error.courseNotFound"
    );
    assert!(courses.get_course(other.id).await.unwrap().is_some());
    assert!(courses.delete_course(other.id).await.unwrap());
}

fn course(org_id: Uuid, created_by: Uuid) -> CreateCourse {
    CreateCourse {
        org_id,
        created_by,
        title: "Rust course".into(),
        description: Some("Rust course description".into()),
        slug: Some("rust-course".into()),
        status: CourseStatus::Draft,
    }
}
