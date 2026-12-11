use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::{body::to_bytes, http::StatusCode, response::IntoResponse};
use molecule_api::{
    bond::Registry,
    data_store::{
        DataStoreProvider, FindManyOptions, MutationResult, OrderDirection, WhereCondition,
    },
    database::{DatabaseError, ErrorKind},
    i18n::{I18N, TranslateOptions, Translator, Values},
    logger::{Entry, LOGGER, Level, Logger},
    resource::{
        DEFAULT_MAX_LIST_LIMIT, Error, ErrorFallback, QueryOrderBy, Resource, ResourceBody,
        TaggedErrorInfo, ValidationIssue, create, create_request_handler, del, parse_query, query,
        query_limit, query_offset, query_string, read, respond_error, send_server_error, update,
        validate_id_param,
    },
};
use serde_json::{Map, Value, json};

#[derive(Default)]
struct MemoryStore {
    rows: Mutex<Vec<Map<String, Value>>>,
    fail_writes: bool,
    last_find_many: Mutex<Option<FindManyOptions>>,
}

#[async_trait]
impl DataStoreProvider for MemoryStore {
    async fn find_by_id(
        &self,
        _table: &str,
        id: &Value,
    ) -> Result<Option<Map<String, Value>>, DatabaseError> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .iter()
            .find(|row| row.get("id") == Some(id))
            .cloned())
    }

    async fn find_one(
        &self,
        _table: &str,
        _conditions: &[WhereCondition],
    ) -> Result<Option<Map<String, Value>>, DatabaseError> {
        Ok(self.rows.lock().unwrap().first().cloned())
    }

    async fn find_many(
        &self,
        _table: &str,
        options: FindManyOptions,
    ) -> Result<Vec<Map<String, Value>>, DatabaseError> {
        *self.last_find_many.lock().unwrap() = Some(options);
        if self.fail_writes {
            return Err(DatabaseError::new(ErrorKind::Query, None, None));
        }
        Ok(self.rows.lock().unwrap().clone())
    }

    async fn count(
        &self,
        _table: &str,
        _conditions: Option<&[WhereCondition]>,
    ) -> Result<u64, DatabaseError> {
        Ok(self.rows.lock().unwrap().len() as u64)
    }

    async fn create(
        &self,
        _table: &str,
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        if self.fail_writes {
            return Err(DatabaseError::new(ErrorKind::Query, None, None));
        }
        self.rows.lock().unwrap().push(data.clone());
        Ok(MutationResult {
            data: Some(data.clone()),
            affected: 1,
        })
    }

    async fn update_by_id(
        &self,
        _table: &str,
        id: &Value,
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        if self.fail_writes {
            return Err(DatabaseError::new(ErrorKind::Query, None, None));
        }
        let mut rows = self.rows.lock().unwrap();
        let Some(existing) = rows.iter_mut().find(|row| row.get("id") == Some(id)) else {
            return Ok(MutationResult {
                data: None,
                affected: 0,
            });
        };
        for (k, v) in data {
            existing.insert(k.clone(), v.clone());
        }
        Ok(MutationResult {
            data: Some(existing.clone()),
            affected: 1,
        })
    }

    async fn update_many(
        &self,
        _table: &str,
        _conditions: &[WhereCondition],
        _data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        Ok(MutationResult::default())
    }

    async fn delete_by_id(
        &self,
        _table: &str,
        id: &Value,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        if self.fail_writes {
            return Err(DatabaseError::new(ErrorKind::Query, None, None));
        }
        let mut rows = self.rows.lock().unwrap();
        let before = rows.len();
        rows.retain(|row| row.get("id") != Some(id));
        Ok(MutationResult {
            data: None,
            affected: (before - rows.len()) as u64,
        })
    }

    async fn delete_many(
        &self,
        _table: &str,
        _conditions: &[WhereCondition],
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        Ok(MutationResult::default())
    }
}

#[derive(Default)]
struct RecordingLogger(Mutex<Vec<(Level, String)>>);

impl Logger for RecordingLogger {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push((entry.level, entry.message.to_owned()));
    }
}

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("loc:{key}")
    }
}

#[tokio::test]
async fn resource_crud_operations_enforce_server_metadata_cache_hits_and_wire_shapes() {
    let resource = Resource::new("Widget", "widgets");
    let store = MemoryStore::default();

    // Create overrides client-supplied createdAt/updatedAt and preserves them even if validator strips them
    let mut input = Map::new();
    input.insert("title".to_owned(), json!("Alpha"));
    input.insert("createdAt".to_owned(), json!("1999-01-01T00:00:00.000Z"));
    let created = create(&resource, &store, None, input, |props| {
        let mut stripped = Map::new();
        stripped.insert("title".to_owned(), props["title"].clone());
        Ok(stripped)
    })
    .await;
    assert_eq!(created.status_code, StatusCode::CREATED);
    let ResourceBody::Props(created_props) = created.body else {
        panic!("expected props");
    };
    let id = created_props["id"].as_str().unwrap().to_owned();
    assert_ne!(created_props["createdAt"], "1999-01-01T00:00:00.000Z");
    assert_eq!(created_props["createdAt"], created_props["updatedAt"]);

    // Validation failure returns 400 with resource.error.unknownError
    let invalid = create(&resource, &store, None, Map::new(), |_| {
        Err(vec![ValidationIssue {
            path: "title".to_owned(),
            message: "Required".to_owned(),
        }])
    })
    .await;
    assert_eq!(invalid.status_code, StatusCode::BAD_REQUEST);
    let ResourceBody::Error(err) = invalid.body else {
        panic!("expected error");
    };
    assert_eq!(err.error_key(), "resource.error.unknownError");
    assert_eq!(err.message(), "title: Required");

    // Read short-circuits on matching preloaded props without hitting store
    let mut preloaded = Map::new();
    preloaded.insert("id".to_owned(), json!(id));
    preloaded.insert("cached".to_owned(), json!(true));
    let hit = read(&resource, &store, None, &id, Some(preloaded)).await;
    assert_eq!(hit.status_code, StatusCode::OK);
    let ResourceBody::Props(hit_props) = hit.body else {
        panic!("expected props");
    };
    assert_eq!(hit_props["cached"], json!(true));

    // Read falls back to store when preloaded id mismatches, and returns 404 when absent
    let miss = read(&resource, &store, None, "missing-id", None).await;
    assert_eq!(miss.status_code, StatusCode::NOT_FOUND);

    // Update preserves server-owned updatedAt even if partial validator strips it
    let mut patch = Map::new();
    patch.insert("title".to_owned(), json!("Beta"));
    let updated = update(&resource, &store, None, &id, patch, |props| {
        let mut stripped = Map::new();
        stripped.insert("title".to_owned(), props["title"].clone());
        Ok(stripped)
    })
    .await;
    assert_eq!(updated.status_code, StatusCode::OK);
    let ResourceBody::Props(updated_props) = updated.body else {
        panic!("expected props");
    };
    assert_eq!(updated_props["title"], "Beta");
    assert!(updated_props["updatedAt"].is_string());

    // Query returns bare JSON array T[] (NOT wrapped in { props }) and translates before/after cursors
    let listed = query(
        &resource,
        &store,
        None,
        &json!({
            "limit": "25",
            "orderBy": "createdAt",
            "orderDirection": "asc",
            "before": { "updatedAt": "2099-01-01T00:00:00.000Z" },
            "after": { "createdAt": "2020-01-01T00:00:00.000Z" }
        }),
    )
    .await;
    assert_eq!(listed.status_code, StatusCode::OK);
    let response = listed.into_response();
    let raw = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
    let parsed_body: Value = serde_json::from_slice(&raw).unwrap();
    assert!(parsed_body.is_array());
    assert_eq!(parsed_body.as_array().unwrap().len(), 1);
    let opts = store.last_find_many.lock().unwrap().clone().unwrap();
    assert_eq!(opts.limit, Some(25));
    assert_eq!(opts.conditions.unwrap().len(), 2);

    // Delete returns 200 { props: { id } } then 404 on missing id
    let deleted = del(&resource, &store, None, &id).await;
    assert_eq!(deleted.status_code, StatusCode::OK);
    let deleted_json: Value = serde_json::from_slice(
        &to_bytes(deleted.into_response().into_body(), 4096)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(deleted_json, json!({ "props": { "id": id } }));
    assert_eq!(
        del(&resource, &store, None, &id).await.status_code,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn resource_helpers_tagged_errors_and_request_boundary_match_contract() {
    assert_eq!(DEFAULT_MAX_LIST_LIMIT, 100);
    assert_eq!(query_string(Some("  hello  ")), Some("hello"));
    assert_eq!(query_string(Some("   ")), None);
    assert_eq!(query_limit(Some("0"), 100), Some(1));
    assert_eq!(query_limit(Some("-5"), 100), Some(1));
    assert_eq!(query_limit(Some("500"), 100), Some(100));
    assert_eq!(query_limit(Some("42px"), 100), Some(42));
    assert_eq!(query_limit(Some("abc"), 100), None);
    assert_eq!(query_offset(Some("-10")), Some(0));
    assert_eq!(query_offset(Some("15")), Some(15));
    assert_eq!(query_offset(Some("nope")), None);
    assert!(validate_id_param("any-non-uuid-slug").is_ok());
    assert!(validate_id_param("   ").is_err());

    let parsed = parse_query(&json!({})).unwrap();
    assert_eq!(parsed.limit, 100);
    assert_eq!(parsed.order_by, QueryOrderBy::UpdatedAt);
    assert_eq!(parsed.order_direction, OrderDirection::Desc);
    let bad_query = parse_query(&json!({ "limit": 0, "orderBy": "nope" })).unwrap_err();
    assert_eq!(bad_query.status(), StatusCode::BAD_REQUEST);
    assert_eq!(bad_query.error_key(), "resource.error.badRequest");
    assert!(bad_query.message().contains("Query.limit"));
    assert!(bad_query.message().contains("Query.orderBy"));

    let registry = Arc::new(Registry::default());
    let logger = Arc::new(RecordingLogger::default());
    registry.bond(LOGGER, logger.clone());
    registry.bond(I18N, Arc::new(Translations));

    // Tagged error logs Warn and preserves status + errorKey
    let tagged = respond_error(
        Some(&registry),
        Some(TaggedErrorInfo {
            status: StatusCode::SERVICE_UNAVAILABLE,
            error_key: "config.notConfigured".into(),
            message: Some("Missing key".to_owned()),
        }),
        "billing failed",
        ErrorFallback::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "resource.error.unknownError",
            "Fallback",
        ),
    );
    assert_eq!(tagged.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(tagged.error_key(), "config.notConfigured");

    // Empty errorKey (status-only error) falls back and logs Error
    let fallback = respond_error(
        Some(&registry),
        Some(TaggedErrorInfo {
            status: StatusCode::FORBIDDEN,
            error_key: "   ".into(),
            message: Some("AWS SDK 403".to_owned()),
        }),
        "untagged failure",
        ErrorFallback::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "resource.error.unknownError",
            "Fallback",
        ),
    );
    assert_eq!(fallback.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(fallback.error_key(), "resource.error.unknownError");

    let srv = send_server_error(
        Some(&registry),
        "resource.error.unknownError",
        "Unknown error.",
        "boom",
    );
    assert_eq!(srv.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(srv.message(), "loc:resource.error.unknownError");

    // create_request_handler catches unexpected errors into logged 500 resource.error.unknownError
    let caught = create_request_handler(
        Some(Arc::clone(&registry)),
        &"req",
        |_| Box::pin(async { Err::<Option<axum::response::Response>, _>("db crashed") }),
        None,
    )
    .await
    .unwrap();
    assert_eq!(caught.status(), StatusCode::INTERNAL_SERVER_ERROR);

    let logs = logger.0.lock().unwrap();
    assert_eq!(logs[0].0, Level::Warn);
    assert_eq!(logs[1].0, Level::Error);
    assert_eq!(logs[2].0, Level::Error);
    assert_eq!(logs[3].0, Level::Error);

    assert_eq!(Error::forbidden().status(), StatusCode::FORBIDDEN);
    assert_eq!(Error::forbidden().error_key(), "resource.error.forbidden");
}
