use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_review::{ReviewRoutes, Reviews};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_review_routes_preserve_rating_pagination_ownership_and_atomic_votes() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    review_contract(database, "rust-review-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL for an isolated rust-prefixed database"]
async fn postgres_review_routes_preserve_rating_pagination_ownership_and_atomic_votes() {
    let target = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated reviews database");
    assert!(
        target
            .rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&target, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-review-{}", Uuid::new_v4().simple());
    let check = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move {
            review_contract(database.clone(), &prefix).await;
            check_postgres_defaults(database.as_ref(), &prefix).await;
        })
        .await
    };
    database
        .query(
            "DELETE FROM reviews WHERE \"resourceId\" = $1",
            &[Parameter::Text(&prefix)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&format!("{prefix}%"))],
        )
        .await
        .unwrap();
    check.unwrap();
}

async fn check_postgres_defaults(database: &dyn Database, resource_id: &str) {
    let user_id = Uuid::new_v4();
    let result = database
        .query(
            r#"INSERT INTO reviews ("resourceType", "resourceId", "userId", rating, title, body)
           VALUES ('rust-product', $1, $2, 5, 'Rust fixture', 'Rust fixture')
           RETURNING id, "createdAt", "updatedAt""#,
            &[Parameter::Text(resource_id), Parameter::Uuid(user_id)],
        )
        .await
        .unwrap();
    let [row] = result.rows.as_slice() else {
        panic!("one review must be created")
    };
    let Cell::Text(id) = &row["id"] else {
        panic!("the database must generate the review ID")
    };
    let review_id = id.parse().unwrap();
    for column in ["createdAt", "updatedAt"] {
        let Cell::Text(timestamp) = &row[column] else {
            panic!("the database must generate {column}")
        };
        chrono::DateTime::parse_from_rfc3339(timestamp).unwrap();
    }
    let vote = database.query(
        r#"INSERT INTO review_helpful ("reviewId", "userId") VALUES ($1, $2) RETURNING "createdAt""#,
        &[Parameter::Uuid(review_id), Parameter::Uuid(user_id)],
    ).await.unwrap();
    assert!(matches!(&vote.rows[0]["createdAt"], Cell::Text(_)));
}

async fn review_contract(database: Arc<dyn Database>, prefix: &str) {
    let secret = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let reviews = Reviews::open(database).await.unwrap();
    let app = auth
        .router()
        .merge(ReviewRoutes::new(reviews, auth, Arc::new(Registry::default())).router());
    let root = format!("/rust-product/{prefix}/reviews");
    let stats = format!("{root}/rating");
    assert_eq!(
        request(&app, "GET", &stats, None, Value::Null).await.body,
        json!({"average":0.0,"count":0,"distribution":{"1":0,"2":0,"3":0,"4":0,"5":0}})
    );
    assert_eq!(
        request(&app, "GET", &root, None, Value::Null).await.body,
        json!({"data":[],"total":0,"limit":20,"offset":0})
    );

    let writer = signup(&app, &format!("{prefix}-writer")).await;
    let reader = signup(&app, &format!("{prefix}-reader")).await;
    let third = signup(&app, &format!("{prefix}-third")).await;
    request(&app, "POST", &root, None, payload(5))
        .await
        .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    let invalid = request(
        &app,
        "POST",
        &root,
        Some(&writer),
        json!({"rating":6,"title":"","body":3}),
    )
    .await;
    invalid.error(StatusCode::BAD_REQUEST, "review.error.validationFailed");
    assert_eq!(
        invalid.body["error"],
        "rating: Too big: expected number to be <=5, title: Too small: expected string to have >=1 characters, body: Invalid input: expected string, received number"
    );

    let original = request(&app, "POST", &root, Some(&writer), payload(5)).await;
    assert_eq!(original.status, StatusCode::CREATED);
    assert_eq!(original.body["userId"], writer.id);
    assert_eq!(original.body["rating"], 5);
    assert_eq!(original.body["helpful"], 0);
    assert_eq!(original.body["resourceType"], "rust-product");
    assert_eq!(original.body["resourceId"], prefix);
    request(&app, "POST", &root, Some(&writer), payload(4))
        .await
        .error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "review.error.createFailed",
        );
    let low = request(&app, "POST", &root, Some(&reader), payload(2)).await;
    assert_eq!(low.status, StatusCode::CREATED);
    verify_legacy_list_query(&app, &root).await;

    let detail = format!("/reviews/{}", original.body["id"].as_str().unwrap());
    assert_eq!(
        request(&app, "GET", &detail, None, Value::Null).await.body,
        original.body
    );
    request(&app, "PUT", &detail, Some(&reader), json!({"rating":1}))
        .await
        .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    request(&app, "DELETE", &detail, Some(&reader), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    request(&app, "PUT", &detail, Some(&writer), json!({"rating":2.5}))
        .await
        .error(StatusCode::BAD_REQUEST, "review.error.validationFailed");
    let invalid_unicode = request(
        &app,
        "POST",
        &root,
        Some(&reader),
        json!({"rating":2.5,"title":"雪".repeat(201),"body":"rust review text"}),
    )
    .await;
    invalid_unicode.error(StatusCode::BAD_REQUEST, "review.error.validationFailed");
    assert_eq!(
        invalid_unicode.body["error"],
        "rating: Invalid input: expected int, received number, title: Too big: expected string to have <=200 characters"
    );
    let updated = request(
        &app,
        "PUT",
        &detail,
        Some(&writer),
        json!({"title":"rust edited","rating":4.0}),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK);
    assert_eq!(updated.body["rating"], 4);
    assert_eq!(updated.body["title"], "rust edited");

    verify_votes(&app, &detail, &reader, &third).await;
    let page = request(
        &app,
        "GET",
        &format!("{root}?limit=1&sortBy=rating&sortDirection=asc"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(page.body["data"][0]["id"], low.body["id"]);
    assert_eq!(page.body["total"], 2);
    assert_eq!(page.body["limit"], 1);
    let empty = request(
        &app,
        "GET",
        &format!("{root}?limit=900&offset=100"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(
        empty.body,
        json!({"data":[],"total":2,"limit":500,"offset":100})
    );
    assert_eq!(
        request(&app, "GET", &stats, None, Value::Null).await.body,
        json!({"average":3.0,"count":2,"distribution":{"1":0,"2":1,"3":0,"4":1,"5":0}})
    );
    let removed = request(&app, "DELETE", &detail, Some(&writer), Value::Null).await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
    assert_eq!(removed.body, Value::Null);
    request(&app, "GET", &detail, None, Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "resource.error.notFound");
}

async fn verify_legacy_list_query(app: &Router, root: &str) {
    let default = request(app, "GET", root, None, Value::Null).await;
    assert_eq!(default.status, StatusCode::OK);
    let default_rows = default.body["data"].as_array().unwrap();
    assert_eq!(default_rows.len(), 2);

    for (query, limit, offset, expected) in [
        ("limit=0&offset=-7rest", 20, -7, default_rows.as_slice()),
        ("limit=%EF%BB%BF1&offset=%C2%851", 1, 0, &default_rows[..1]),
        (
            "limit=1&limit=2&offset=1&offset=-7",
            1,
            1,
            &default_rows[1..],
        ),
        (
            "limit=900&sortBy=rating&sortBy=helpful",
            500,
            0,
            default_rows.as_slice(),
        ),
    ] {
        let page = request(app, "GET", &format!("{root}?{query}"), None, Value::Null).await;
        assert_eq!(page.status, StatusCode::OK, "query {query}");
        assert_eq!(
            page.body,
            json!({"data":expected,"total":2,"limit":limit,"offset":offset})
        );
    }

    let sorted = request(
        app,
        "GET",
        &format!("{root}?limit=15.5&sortBy=rating&sortDirection=desc"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(sorted.status, StatusCode::OK);
    assert_eq!(sorted.body["limit"], 15);
    assert_eq!(sorted.body["data"][0]["rating"], 5);
    assert_eq!(sorted.body["data"][1]["rating"], 2);
}

async fn verify_votes(app: &Router, detail: &str, reader: &Actor, third: &Actor) {
    let helpful = format!("{detail}/helpful");
    request(app, "POST", &helpful, None, Value::Null)
        .await
        .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    let (left, retry, right) = tokio::join!(
        request(app, "POST", &helpful, Some(reader), Value::Null),
        request(app, "POST", &helpful, Some(reader), Value::Null),
        request(app, "POST", &helpful, Some(third), Value::Null),
    );
    for vote in [left, retry, right] {
        assert_eq!(vote.status, StatusCode::NO_CONTENT);
        assert_eq!(vote.body, Value::Null);
    }
    assert_eq!(
        request(app, "GET", detail, None, Value::Null).await.body["helpful"],
        2
    );
    let unknown = format!("/reviews/{}/helpful", Uuid::new_v4());
    assert_eq!(
        request(app, "POST", &unknown, Some(reader), Value::Null)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
}

fn payload(rating: u8) -> Value {
    json!({"rating":rating,"title":"rust rating","body":"rust written review"})
}

struct Actor {
    id: String,
    token: String,
}

async fn signup(app: &Router, username: &str) -> Actor {
    let response = request(app,"POST","/users",None,json!({
        "email":format!("{username}@example.test"),"username":username,"password":Uuid::new_v4().to_string()
    })).await;
    assert_eq!(response.status, StatusCode::CREATED);
    Actor {
        id: response.body["user"]["id"].as_str().unwrap().to_owned(),
        token: response.body["accessToken"].as_str().unwrap().to_owned(),
    }
}

struct ResultBody {
    status: StatusCode,
    body: Value,
}

impl ResultBody {
    #[track_caller]
    fn error(&self, status: StatusCode, key: &str) {
        assert_eq!(
            self.status, status,
            "public error key: {}",
            self.body["errorKey"]
        );
        assert_eq!(self.body["errorKey"], key);
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    actor: Option<&Actor>,
    body: Value,
) -> ResultBody {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(actor) = actor {
        request = request.header(header::AUTHORIZATION, format!("Bearer {}", actor.token));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (head, body) = response.into_parts();
    let body = to_bytes(body, 256 * 1024).await.unwrap();
    let body = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap()
    };
    ResultBody {
        status: head.status,
        body,
    }
}

#[tokio::test]
async fn sqlite_review_sorting_rounding_empty_patch_and_programmatic_service() {
    use molecule_api_review::{Rating, ReviewInput, ReviewPatch, ReviewQuery, Sort};

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let secret = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let reviews = Reviews::open(database).await.unwrap();
    let app = auth
        .router()
        .merge(ReviewRoutes::new(reviews.clone(), auth, Arc::new(Registry::default())).router());

    let u1 = signup(&app, "sort-u1").await;
    let u2 = signup(&app, "sort-u2").await;
    let u3 = signup(&app, "sort-u3").await;
    let root = "/course/course-42/reviews";
    let stats_url = format!("{root}/rating");

    // Create three reviews with ratings 5, 4, 4 -> average = 13/3 = 4.333... -> 4.3.
    let r1 = request(&app, "POST", root, Some(&u1), payload(5)).await;
    let r2 = request(&app, "POST", root, Some(&u2), payload(4)).await;
    let r3 = request(&app, "POST", root, Some(&u3), payload(4)).await;
    assert_eq!(r1.status, StatusCode::CREATED);
    assert_eq!(r2.status, StatusCode::CREATED);
    assert_eq!(r3.status, StatusCode::CREATED);

    let r1_id = r1.body["id"].as_str().unwrap();
    let r2_id = r2.body["id"].as_str().unwrap();
    let r3_id = r3.body["id"].as_str().unwrap();

    assert_eq!(
        request(&app, "GET", &stats_url, None, Value::Null)
            .await
            .body,
        json!({"average": 4.3, "count": 3, "distribution": {"1": 0, "2": 0, "3": 0, "4": 2, "5": 1}})
    );

    // Edit r2 from 4 -> 5 => 5, 5, 4 -> 14/3 = 4.666... -> 4.7.
    let edited = request(
        &app,
        "PUT",
        &format!("/reviews/{r2_id}"),
        Some(&u2),
        json!({"rating": 5}),
    )
    .await;
    assert_eq!(edited.status, StatusCode::OK);
    assert_eq!(
        request(&app, "GET", &stats_url, None, Value::Null)
            .await
            .body["average"],
        4.7
    );

    // Empty PATCH `{}` preserves existing fields cleanly.
    let noop = request(
        &app,
        "PUT",
        &format!("/reviews/{r1_id}"),
        Some(&u1),
        json!({}),
    )
    .await;
    assert_eq!(noop.status, StatusCode::OK);
    assert_eq!(noop.body["rating"], 5);
    assert_eq!(noop.body["title"], "rust rating");

    // Helpful votes: r3 gets 2 votes, r2 gets 1 vote, r1 gets 0 votes.
    for voter in [&u1, &u2] {
        assert_eq!(
            request(
                &app,
                "POST",
                &format!("/reviews/{r3_id}/helpful"),
                Some(voter),
                Value::Null
            )
            .await
            .status,
            StatusCode::NO_CONTENT
        );
    }
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/reviews/{r2_id}/helpful"),
            Some(&u1),
            Value::Null
        )
        .await
        .status,
        StatusCode::NO_CONTENT
    );

    // Sort by helpful descending and ascending.
    let by_helpful_desc = request(
        &app,
        "GET",
        &format!("{root}?sortBy=helpful&sortDirection=desc"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(by_helpful_desc.body["data"][0]["id"], r3_id);
    assert_eq!(by_helpful_desc.body["data"][1]["id"], r2_id);
    assert_eq!(by_helpful_desc.body["data"][2]["id"], r1_id);

    let by_helpful_asc = request(
        &app,
        "GET",
        &format!("{root}?sortBy=helpful&sortDirection=asc"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(by_helpful_asc.body["data"][0]["id"], r1_id);
    assert_eq!(by_helpful_asc.body["data"][2]["id"], r3_id);

    // Non-UUID reviewId routes: GET/PUT/DELETE return 404, POST helpful returns 204.
    request(&app, "GET", "/reviews/not-a-uuid", None, Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    request(
        &app,
        "PUT",
        "/reviews/not-a-uuid",
        Some(&u1),
        json!({"rating": 3}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    request(
        &app,
        "DELETE",
        "/reviews/not-a-uuid",
        Some(&u1),
        Value::Null,
    )
    .await
    .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    assert_eq!(
        request(
            &app,
            "POST",
            "/reviews/not-a-uuid/helpful",
            Some(&u1),
            Value::Null
        )
        .await
        .status,
        StatusCode::NO_CONTENT
    );

    // Overlong resourceId (> 255 UTF-16 code units) rejected with 400 review.error.missingResource.
    let overlong = format!("/course/{}/reviews", "a".repeat(256));
    request(&app, "GET", &overlong, None, Value::Null)
        .await
        .error(StatusCode::BAD_REQUEST, "review.error.missingResource");

    // Delete r3 (4-star) -> leaves two 5-star reviews (average 5.0, count 2).
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/reviews/{r3_id}"),
            Some(&u3),
            Value::Null
        )
        .await
        .status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", &stats_url, None, Value::Null)
            .await
            .body,
        json!({"average": 5.0, "count": 2, "distribution": {"1": 0, "2": 0, "3": 0, "4": 0, "5": 2}})
    );

    // Programmatic service constructors validate bounds and execute CRUD cleanly.
    assert!(ReviewInput::new(Rating::new(5).unwrap(), "", "body").is_err());
    assert!(ReviewPatch::new(None, Some(String::new()), None).is_err());
    let uid = Uuid::new_v4();
    let created = reviews
        .create(
            "book",
            "book-1",
            uid,
            ReviewInput::new(Rating::new(4).unwrap(), "Great", "Loved it").unwrap(),
        )
        .await
        .unwrap();
    let updated = reviews
        .update(
            created.id,
            uid,
            ReviewPatch::new(Some(Rating::new(5).unwrap()), None, Some("Updated".into())).unwrap(),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(updated.rating.value(), 5);
    assert_eq!(updated.body, "Updated");
    let listed = reviews
        .list(
            "book",
            "book-1",
            ReviewQuery {
                sort: Sort::Helpful,
                ascending: false,
                ..ReviewQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(listed.total, 1);
    assert!(reviews.delete(created.id, uid).await.unwrap());
    assert!(!reviews.delete(created.id, uid).await.unwrap());
}
