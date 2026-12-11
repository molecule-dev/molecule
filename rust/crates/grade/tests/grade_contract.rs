use std::sync::Arc;

use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::Database,
    jwt::{Algorithm, JwtProvider, SignOptions, VerifyOptions},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_grade::{
    GRADE_ADMIN_PERMISSION, GRADE_PERMISSION_ACTION, GRADE_PERMISSION_RESOURCE, GradeRoutes,
    GradeScale, GradeScaleRung, Grades, TrustedGradeClaims, compute_course_average, compute_gpa,
    compute_transcript, resolve_letter, resolve_rung, to_percent,
};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_grades_scope_records_and_preserve_academic_wire_shapes() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_grades_scope_records_and_preserve_academic_wire_shapes() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated grade database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database = Postgres::open(&address, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

async fn contract(database: Arc<dyn Database>) {
    let store = Grades::open(database.clone()).await.unwrap();
    let auth_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &auth_key, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(GradeRoutes::new(store, auth, Arc::new(Registry::default())).router());
    let (admin, admin_token) = register(&app, "admin").await;
    let (student, student_token) = register(&app, "student").await;
    let (other, other_token) = register(&app, "other").await;
    let operator = app.clone().layer(Extension(TrustedGradeClaims {
        user: admin,
        is_admin: false,
        role: None,
        roles: Vec::new(),
        permissions: vec!["grade:manage".into()],
    }));

    let enrollment = Uuid::new_v4();
    let course = Uuid::new_v4();
    let scale = GradeScale {
        name: "Rust fixture".into(),
        rungs: vec![
            GradeScaleRung {
                letter: "below".into(),
                min_percent: 0.0,
                gpa_points: 1.0,
            },
            GradeScaleRung {
                letter: "test".into(),
                min_percent: 85.0,
                gpa_points: 2.0,
            },
        ],
    };
    assert_eq!(resolve_letter(85.0, &scale), Some("test"));
    let mut input = json!({ "enrollmentId":enrollment,"assignmentId":Uuid::new_v4(),"userId":student,"courseId":course,"scorePoints":90.0,"maxPoints":100.0,"comment":"Rust feedback","scale":scale });
    assert_eq!(call(&app, "GET", "/grades", None, Value::Null).await.0, 401);
    assert_eq!(
        call(
            &operator,
            "POST",
            "/grades",
            Some(&student_token),
            input.clone()
        )
        .await
        .1["errorKey"],
        "grade.error.forbidden"
    );
    assert_eq!(
        call(&app, "POST", "/grades", Some(&admin_token), input.clone())
            .await
            .0,
        403
    );
    let signer = JsonWebToken::hmac(Algorithm::HS256, &auth_key).unwrap();
    let mut signed = signer
        .verify(&admin_token, VerifyOptions::default())
        .unwrap()
        .claims;
    signed.remove("exp");
    signed.insert("permissions".to_owned(), json!(["grade:manage"]));
    let signed_admin = signer.sign(signed, SignOptions::default()).unwrap();
    let (status, grade) = call(&app, "POST", "/grades", Some(&signed_admin), input.clone()).await;
    assert_eq!(status, 201);
    assert_eq!(grade["letter"], "test");
    assert_eq!(grade["comment"], "Rust feedback");
    assert_eq!(grade["userId"], json!(student));
    assert_eq!(grade["courseId"], json!(course));
    assert_eq!(grade["postedAt"], grade["createdAt"]);
    let path = format!("/grades/{}", grade["id"].as_str().unwrap());
    let duplicate = call(
        &operator,
        "POST",
        "/grades",
        Some(&admin_token),
        input.clone(),
    )
    .await;
    assert_eq!(
        (duplicate.0, duplicate.1["errorKey"].as_str()),
        (StatusCode::CONFLICT, Some("grade.error.duplicate"))
    );

    input["assignmentId"] = json!(Uuid::new_v4());
    input["userId"] = json!(other);
    input["scorePoints"] = json!(0.0);
    let conflicting = call(
        &operator,
        "POST",
        "/grades",
        Some(&admin_token),
        input.clone(),
    )
    .await;
    assert_eq!(
        (conflicting.0, conflicting.1["errorKey"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("grade.error.invalidEnrollment")
        )
    );
    input["enrollmentId"] = json!(Uuid::new_v4());
    let (status, other_grade) = call(&operator, "POST", "/grades", Some(&admin_token), input).await;
    assert_eq!(status, 201);
    let other_path = format!("/grades/{}", other_grade["id"].as_str().unwrap());

    let forced_scope = format!("/grades?userId={other}&perPage=1");
    assert_eq!(
        call(
            &app,
            "GET",
            &forced_scope,
            Some(&student_token),
            Value::Null
        )
        .await
        .1,
        json!({"data":[grade.clone()],"page":1,"perPage":1})
    );
    assert_eq!(
        call(
            &operator,
            "GET",
            &forced_scope,
            Some(&admin_token),
            Value::Null
        )
        .await
        .1["data"][0]["id"],
        other_grade["id"]
    );
    assert_eq!(
        call(&app, "GET", &path, Some(&other_token), Value::Null)
            .await
            .0,
        403
    );
    assert_eq!(
        call(&app, "GET", &path, Some(&student_token), Value::Null)
            .await
            .1,
        grade
    );
    assert_eq!(
        call(
            &app,
            "PATCH",
            &path,
            Some(&student_token),
            json!({"scorePoints":100})
        )
        .await
        .0,
        403
    );
    assert_eq!(
        call(
            &operator,
            "PATCH",
            &path,
            Some(&admin_token),
            json!({"maxPoints":5})
        )
        .await
        .1["errorKey"],
        "grade.error.scoreOutOfRange"
    );
    let edited = call(
        &operator,
        "PATCH",
        &path,
        Some(&admin_token),
        json!({"scorePoints":95.0,"comment":null}),
    )
    .await
    .1;
    assert_eq!(edited["scorePoints"], 95.0);
    assert_eq!(edited["letter"], "test");
    assert!(edited["comment"].is_null());

    let average_path = format!("/enrollments/{enrollment}/grade-average");
    let own_average = json!({"enrollmentId":enrollment,"userId":student,"courseId":course,"earnedPoints":95.0,"possiblePoints":100.0,"averagePercent":95.0,"letter":"A","gradeCount":1});
    assert_eq!(
        call(
            &app,
            "GET",
            &average_path,
            Some(&student_token),
            Value::Null
        )
        .await
        .1,
        own_average
    );
    assert!(
        call(
            &app,
            "GET",
            &format!("{average_path}?scale=raw"),
            Some(&student_token),
            Value::Null
        )
        .await
        .1["letter"]
            .is_null()
    );
    let gpa = format!("/users/{student}/gpa");
    assert_eq!(
        call(&app, "GET", &gpa, Some(&other_token), Value::Null)
            .await
            .0,
        403
    );
    assert_eq!(
        call(&app, "GET", &gpa, Some(&student_token), Value::Null)
            .await
            .1,
        json!({"userId":student,"gpa":4.0,"courseCount":1})
    );
    let transcript = format!("/users/{student}/transcript?scale=raw");
    assert_eq!(
        call(
            &operator,
            "GET",
            &transcript,
            Some(&admin_token),
            Value::Null
        )
        .await
        .1,
        json!({"userId":student,"lines":[{"courseId":course,"enrollmentId":enrollment,"averagePercent":95.0,"letter":null,"gradeCount":1}],"gpa":null})
    );

    assert_eq!(
        call(&app, "DELETE", &path, Some(&student_token), Value::Null)
            .await
            .0,
        403
    );
    assert_eq!(
        call(&operator, "DELETE", &path, Some(&admin_token), Value::Null)
            .await
            .0,
        204
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &average_path,
            Some(&student_token),
            Value::Null
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(
            &operator,
            "DELETE",
            &other_path,
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        204
    );
    assert_eq!(
        call(&app, "GET", &gpa, Some(&student_token), Value::Null)
            .await
            .1["errorKey"],
        "grade.error.noGrades"
    );

    let enrollment = Uuid::new_v4();
    let input = |user| {
        json!({
            "enrollmentId": enrollment, "assignmentId": Uuid::new_v4(), "userId": user,
            "courseId": course, "scorePoints": 50, "maxPoints": 100,
        })
    };
    let (first, second) = tokio::join!(
        call(
            &operator,
            "POST",
            "/grades",
            Some(&admin_token),
            input(student)
        ),
        call(
            &operator,
            "POST",
            "/grades",
            Some(&admin_token),
            input(other)
        ),
    );
    let [accepted, rejected] = if first.0 == 201 {
        [first, second]
    } else {
        [second, first]
    };
    assert_eq!(accepted.0, 201);
    assert_eq!(
        (rejected.0, rejected.1["errorKey"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("grade.error.invalidEnrollment")
        )
    );
    let list = call(
        &operator,
        "GET",
        &format!("/grades?enrollmentId={enrollment}"),
        Some(&admin_token),
        Value::Null,
    )
    .await;
    assert_eq!(list.1["data"], json!([accepted.1]));
}

#[tokio::test]
async fn grade_validation_scales_multi_course_aggregates_and_cross_student_denial_match_contract() {
    assert_eq!(GRADE_PERMISSION_ACTION, "manage");
    assert_eq!(GRADE_PERMISSION_RESOURCE, "grade");
    assert_eq!(GRADE_ADMIN_PERMISSION, "grade:manage");

    // Scale edge cases: default US 4.0 scale, unsorted rungs, empty scale, NaN, out-of-range, to_percent.
    let default_scale = GradeScale::default();
    assert_eq!(default_scale.name, "US 4.0 plus/minus");
    assert_eq!(resolve_letter(93.0, &default_scale), Some("A"));
    assert_eq!(resolve_letter(92.9, &default_scale), Some("A-"));
    assert_eq!(resolve_letter(60.0, &default_scale), Some("D"));
    assert_eq!(resolve_letter(59.9, &default_scale), Some("F"));
    assert_eq!(resolve_letter(105.0, &default_scale), Some("A"));
    assert_eq!(resolve_letter(-1.0, &default_scale), None);
    assert_eq!(resolve_letter(f64::NAN, &default_scale), None);
    assert_eq!(
        resolve_rung(
            80.0,
            &GradeScale {
                name: "empty".into(),
                rungs: vec![]
            }
        ),
        None
    );
    assert_eq!(to_percent(10.0, 0.0), None);
    assert_eq!(to_percent(10.0, -5.0), None);
    assert_eq!(to_percent(45.0, 50.0), Some(90.0));

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let store = Grades::open(database.clone()).await.unwrap();
    let auth_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &auth_key, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(GradeRoutes::new(store, auth, Arc::new(Registry::default())).router());
    let (admin, admin_token) = register(&app, "admin-edge").await;
    let (student, student_token) = register(&app, "student-edge").await;
    let (_, other_token) = register(&app, "other-edge").await;
    let operator = app.clone().layer(Extension(TrustedGradeClaims {
        user: admin,
        is_admin: true,
        role: Some("admin".into()),
        roles: vec!["admin".into()],
        permissions: Vec::new(),
    }));

    // Missing / whitespace-only foreign keys -> 400 grade.error.foreignKeysRequired.
    let missing_fk = call(
        &operator,
        "POST",
        "/grades",
        Some(&admin_token),
        json!({
            "enrollmentId": "   ",
            "assignmentId": Uuid::new_v4(),
            "userId": student,
            "courseId": Uuid::new_v4(),
            "scorePoints": 10,
            "maxPoints": 20
        }),
    )
    .await;
    assert_eq!(
        (missing_fk.0, missing_fk.1["errorKey"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("grade.error.foreignKeysRequired")
        )
    );

    // Non-positive maxPoints & negative / exceeding scorePoints -> 400.
    let enr_a = Uuid::new_v4();
    let course_a = Uuid::new_v4();
    let bad_max = call(
        &operator,
        "POST",
        "/grades",
        Some(&admin_token),
        json!({
            "enrollmentId": enr_a,
            "assignmentId": Uuid::new_v4(),
            "userId": student,
            "courseId": course_a,
            "scorePoints": 0,
            "maxPoints": 0
        }),
    )
    .await;
    assert_eq!(
        (bad_max.0, bad_max.1["errorKey"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("grade.error.maxPointsPositive")
        )
    );

    let bad_score = call(
        &operator,
        "POST",
        "/grades",
        Some(&admin_token),
        json!({
            "enrollmentId": enr_a,
            "assignmentId": Uuid::new_v4(),
            "userId": student,
            "courseId": course_a,
            "scorePoints": -1,
            "maxPoints": 10
        }),
    )
    .await;
    assert_eq!(
        (bad_score.0, bad_score.1["errorKey"].as_str()),
        (StatusCode::BAD_REQUEST, Some("grade.error.scoreOutOfRange"))
    );

    // Missing resource 404s on GET / PATCH / DELETE.
    let missing_id = format!("/grades/{}", Uuid::new_v4());
    assert_eq!(
        call(
            &operator,
            "GET",
            &missing_id,
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(
            &operator,
            "PATCH",
            &missing_id,
            Some(&admin_token),
            json!({"scorePoints": 10})
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(
            &operator,
            "DELETE",
            &missing_id,
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        404
    );

    // Multi-course aggregates:
    // Course A: 10/10 quiz + 80/100 exam = 90/110 = 81.818...% -> B- (2.7)
    // Course B: 95/100 exam = 95% -> A (4.0)
    // Unweighted GPA = (2.7 + 4.0) / 2 = 3.35 across 2 courses.
    let enr_b = Uuid::new_v4();
    let course_b = Uuid::new_v4();
    let mut posted = Vec::new();
    for (enr, crs, score, max) in [
        (enr_a, course_a, 10.0, 10.0),
        (enr_a, course_a, 80.0, 100.0),
        (enr_b, course_b, 95.0, 100.0),
    ] {
        let (st, row) = call(
            &operator,
            "POST",
            "/grades",
            Some(&admin_token),
            json!({
                "enrollmentId": enr,
                "assignmentId": Uuid::new_v4(),
                "userId": student,
                "courseId": crs,
                "scorePoints": score,
                "maxPoints": max
            }),
        )
        .await;
        assert_eq!(st, 201);
        posted.push(serde_json::from_value(row).unwrap());
    }

    // Cross-student course average & transcript are forbidden (403).
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("/enrollments/{enr_a}/grade-average"),
            Some(&other_token),
            Value::Null
        )
        .await
        .0,
        403
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("/users/{student}/transcript"),
            Some(&other_token),
            Value::Null
        )
        .await
        .0,
        403
    );

    // Student sees scaled course average (B-) and full scaled transcript + GPA (3.35).
    let (avg_status, avg_body) = call(
        &app,
        "GET",
        &format!("/enrollments/{enr_a}/grade-average"),
        Some(&student_token),
        Value::Null,
    )
    .await;
    assert_eq!(avg_status, 200);
    assert_eq!(avg_body["letter"], "B-");
    assert_eq!(avg_body["gradeCount"], 2);
    assert_eq!(avg_body["earnedPoints"], 90.0);
    assert_eq!(avg_body["possiblePoints"], 110.0);

    let (tx_status, tx_body) = call(
        &app,
        "GET",
        &format!("/users/{student}/transcript"),
        Some(&student_token),
        Value::Null,
    )
    .await;
    assert_eq!(tx_status, 200);
    assert_eq!(tx_body["lines"].as_array().unwrap().len(), 2);
    assert!((tx_body["gpa"].as_f64().unwrap() - 3.35).abs() < 1e-9);

    // Pure aggregation helpers match HTTP responses.
    let pure_avg = compute_course_average(&posted[0..2], Some(&default_scale)).unwrap();
    assert_eq!(pure_avg.letter.as_deref(), Some("B-"));
    let pure_gpa = compute_gpa(&posted, &default_scale).unwrap();
    assert_eq!(pure_gpa.course_count, 2);
    assert!((pure_gpa.gpa - 3.35).abs() < 1e-9);
    let (pure_tx, counted) = compute_transcript(&posted, Some(&default_scale)).unwrap();
    assert_eq!(counted, 2);
    assert_eq!(pure_tx.lines.len(), 2);
}

async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-grade-{label}-{}", Uuid::new_v4().simple());
    let response = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":name,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(response.0, 201);
    (
        response.1["user"]["id"].as_str().unwrap().parse().unwrap(),
        response.1["accessToken"].as_str().unwrap().into(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        request = request.header(header::CONTENT_TYPE, "application/json");
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
