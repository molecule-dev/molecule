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
    GradeRoutes, GradeScale, GradeScaleRung, Grades, TrustedGradeClaims, resolve_letter,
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
