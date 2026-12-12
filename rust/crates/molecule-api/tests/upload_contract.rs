use std::collections::BTreeMap;
use std::io::Cursor;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::{Body, Bytes, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use axum::routing::post;
use axum::{Extension, Json, Router};
use futures_util::StreamExt;
use molecule_api::bond::Registry;
use molecule_api::logger::{Entry, LOGGER, Level, Logger};
use molecule_api::middleware::body::BodyParser;
use molecule_api::middleware::upload::{
    AxumUploadParser, ParsedUploads, UPLOAD_PARSER_FACTORY, UploadFields, UploadOptions,
    accepts_type, create_upload_parser, format_byte_limit,
};
use molecule_api::uploads::{
    BLOCKED_UPLOAD_TYPES, FileStream, ReceiveUploadsError, RefusalValue, SendUploadOptions,
    UPLOADS, Upload, UploadError, UploadProvider, UploadRefusal, UploadedFile,
    blocked_type_refusal, discard_uploads, get_provider, get_uploads, has_provider,
    receive_uploads, send_upload, set_provider,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;
use tokio::time::timeout;
use tower::ServiceExt;

const BOUNDARY: &str = "rust-multipart-contract";
const CONTENT_TYPE: &str = "multipart/form-data; boundary=rust-multipart-contract";

#[derive(Default)]
struct Storage {
    calls: AtomicUsize,
    files: Mutex<BTreeMap<String, Vec<u8>>>,
    deletions: Mutex<Vec<String>>,
    fail_next_delete: AtomicBool,
    refusal: Mutex<Option<UploadRefusal>>,
    started: Notify,
    cancelled: Notify,
}

#[async_trait]
impl UploadProvider for Storage {
    async fn upload(&self, mut upload: Upload) -> Result<UploadedFile, UploadError> {
        let count = self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(refusal) = self.refusal.lock().unwrap().take() {
            return Err(refusal.into());
        }
        let mut bytes = Vec::new();
        self.started.notify_one();
        tokio::select! {
            biased;
            () = upload.cancel.cancelled() => {
                self.cancelled.notify_one();
                return Err(UploadError::Aborted);
            }
            result = upload.stream.read_to_end(&mut bytes) => result.map_err(|_| UploadError::Unavailable)?,
        };
        let id = format!("rust-file-{count}");
        let size = bytes.len() as u64;
        self.files.lock().unwrap().insert(id.clone(), bytes);
        Ok(UploadedFile {
            id,
            size,
            fieldname: upload.fieldname,
            filename: upload.filename.unwrap_or_default(),
            encoding: upload.encoding,
            mimetype: upload.mime_type,
            uploaded: true,
            location: None,
        })
    }

    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError> {
        Ok(self
            .files
            .lock()
            .unwrap()
            .get(id)
            .map(|bytes| Box::pin(Cursor::new(bytes.clone())) as FileStream))
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        self.deletions.lock().unwrap().push(id.to_owned());
        if self.fail_next_delete.swap(false, Ordering::SeqCst) {
            return Err(UploadError::Unavailable);
        }
        self.files.lock().unwrap().remove(id);
        Ok(())
    }

    async fn ping(&self) -> Result<(), UploadError> {
        Ok(())
    }
}

#[derive(Default)]
struct RecordedLevels(Mutex<Vec<Level>>);

impl Logger for RecordedLevels {
    fn emit(&self, entry: Entry<'_>) {
        self.0.lock().unwrap().push(entry.level);
    }
}

fn mounted(routes: Router, store: Arc<Storage>, options: UploadOptions) -> Router {
    let registry = Arc::new(Registry::default());
    assert!(create_upload_parser(&registry, options.clone()).is_err());
    registry.bond(UPLOADS, store);
    registry.bond(UPLOAD_PARSER_FACTORY, Arc::new(AxumUploadParser));
    let routes = create_upload_parser(&registry, options)
        .unwrap()
        .mount(routes);
    BodyParser::default()
        .mount(routes)
        .layer(Extension(registry))
}

fn file_part(field: &str, name: &str, mime: &str, payload: &str) -> String {
    format!(
        "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n{payload}\r\n"
    )
}

fn text_part(name: &str, value: &str) -> String {
    format!("--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
}

fn request(path: &str, parts: &[String]) -> Request<Body> {
    Request::post(path)
        .header(header::CONTENT_TYPE, CONTENT_TYPE)
        .body(Body::from(format!("{}--{BOUNDARY}--\r\n", parts.concat())))
        .unwrap()
}

async fn read(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishedMultipartCase {
    required: bool,
    refused: bool,
    content_type: String,
    input: String,
    status: u16,
    value: Value,
}

#[derive(Deserialize)]
struct PublishedMultipartReference {
    cases: Vec<PublishedMultipartCase>,
    sizes: Vec<PublishedFileSize>,
    types: Vec<PublishedMimeMatch>,
}

#[derive(Deserialize)]
struct PublishedFileSize {
    bytes: u64,
    text: String,
}

#[derive(Deserialize)]
struct PublishedMimeMatch {
    types: Vec<String>,
    declared: String,
    accepted: bool,
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_EXPRESS_BODY_JS_MODULE pointing to the published Express provider"]
async fn multipart_contract_matches_the_published_express_provider() {
    let module = std::env::var_os("MOLECULE_TEST_EXPRESS_BODY_JS_MODULE")
        .expect("configure the published Express body parser entrypoint");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/express-multipart-reference.mjs"
        ))
        .arg(module)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published Express multipart fixture failed"
    );
    let reference: PublishedMultipartReference = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reference.sizes.len(), 7);
    for size in reference.sizes {
        assert_eq!(format_byte_limit(size.bytes), size.text);
    }
    assert_eq!(reference.types.len(), 5);
    for media in reference.types {
        assert_eq!(accepts_type(&media.types, &media.declared), media.accepted);
    }
    assert_eq!(reference.cases.len(), 12);
    for (index, case) in reference.cases.into_iter().enumerate() {
        let store = Arc::new(Storage::default());
        if case.refused {
            *store.refusal.lock().unwrap() = Some(
                UploadRefusal::new("rust.upload.policy", "The fixture file is blocked.")
                    .with_status(StatusCode::UNPROCESSABLE_ENTITY)
                    .unwrap(),
            );
        }
        let app = mounted(
            Router::new().route(
                "/file",
                post(
                    |Extension(files): Extension<ParsedUploads>,
                     Extension(fields): Extension<UploadFields>| async move {
                        let files = files.files().into_iter().map(|file| {
                        json!({"name":file.filename,"mime":file.mimetype,"size":file.size})
                    }).collect::<Vec<_>>();
                        (
                            StatusCode::CREATED,
                            Json(json!({"files":files,"fields":fields.0})),
                        )
                    },
                ),
            ),
            store,
            UploadOptions {
                max_file_bytes: 5,
                max_fields: 2,
                max_field_bytes: 5,
                types: vec!["text/*".to_owned()],
                required: case.required,
                ..UploadOptions::new("photo")
            },
        );
        let request = Request::post("/file")
            .header(header::CONTENT_TYPE, case.content_type)
            .body(Body::from(case.input))
            .unwrap();
        let (status, value) = read(app.oneshot(request).await.unwrap()).await;
        assert_eq!(
            status.as_u16(),
            case.status,
            "published multipart case {index}"
        );
        assert_eq!(value, case.value, "published multipart case {index}");
    }
}

#[tokio::test]
async fn multipart_routes_receive_bounded_streams_and_preserve_successful_files() {
    let store = Arc::new(Storage::default());
    let app = mounted(
        Router::new().route(
            "/file",
            post(
                |Extension(files): Extension<ParsedUploads>,
                 Extension(fields): Extension<UploadFields>| async move {
                    (
                        StatusCode::CREATED,
                        Json(json!({"files": files.files(), "fields": fields.0})),
                    )
                },
            ),
        ),
        Arc::clone(&store),
        UploadOptions {
            max_file_bytes: 5,
            max_field_bytes: 5,
            types: vec!["TEXT/*".to_owned()],
            ..UploadOptions::new("photo")
        },
    );
    let response = read(
        app.oneshot(request(
            "/file",
            &[
                text_part("label", "first"),
                text_part("label", "last"),
                file_part(
                    "photo",
                    "client/rust-file.txt",
                    "text/plain; charset=UTF-8",
                    "hello",
                ),
            ],
        ))
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(
        response,
        (
            StatusCode::CREATED,
            json!({
                "fields":{"label":"last"}, "files":[{"id":"rust-file-0","fieldname":"photo","filename":"rust-file.txt","encoding":"7bit","mimetype":"text/plain","size":5,"uploaded":true}]
            })
        )
    );
    assert_eq!(store.files.lock().unwrap()["rust-file-0"], b"hello");
    assert!(store.deletions.lock().unwrap().is_empty());
}

#[tokio::test]
async fn multipart_route_resolves_named_storage_and_tracks_the_selected_field() {
    let registry = Arc::new(Registry::default());
    let default = Arc::new(Storage::default());
    let selected = Arc::new(Storage::default());
    registry.bond(UPLOADS, default.clone());
    registry.bond_named(UPLOADS, "rust-route-storage", selected.clone());
    registry.bond(UPLOAD_PARSER_FACTORY, Arc::new(AxumUploadParser));
    let parser = create_upload_parser(&registry, UploadOptions::new("photo"))
        .unwrap()
        .with_storage(|bonds| bonds.get_named(UPLOADS, "rust-route-storage"));
    let app = parser
        .mount(Router::new().route(
            "/file",
            post(|Extension(files): Extension<ParsedUploads>| async move {
                assert!(files.files_for("document").is_empty());
                assert_eq!(files.files_for("photo").len(), 1);
                StatusCode::CREATED
            }),
        ))
        .layer(Extension(registry));
    let response = app
        .oneshot(request(
            "/file",
            &[file_part("photo", "rust-file.txt", "text/plain", "hello")],
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(selected.files.lock().unwrap()["rust-file-0"], b"hello");
    assert_eq!(default.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn upload_routes_validate_active_types_and_refuse_before_storage_by_default() {
    let registry = Arc::new(Registry::default());
    let storage = Arc::new(Storage::default());
    let logger = Arc::new(RecordedLevels::default());
    assert!(!has_provider(&registry));
    let missing = get_provider(&registry)
        .err()
        .expect("uploads are not bonded yet");
    assert_eq!(
        missing.to_string(),
        "Upload provider not configured. Call setProvider() first."
    );
    assert!(std::error::Error::source(&missing).is_some());
    assert!(BLOCKED_UPLOAD_TYPES.contains(&"image/svg+xml"));
    assert!(blocked_type_refusal("Application/Atom+XML; charset=utf-8", false).is_some());
    assert!(blocked_type_refusal("Application/Atom+XML; charset=utf-8", true).is_none());
    assert!(matches!(
        receive_uploads(&registry, UploadOptions::new("photo")),
        Err(ReceiveUploadsError::MissingParser(_))
    ));
    set_provider(&registry, storage.clone()).unwrap();
    assert!(has_provider(&registry));
    registry.bond(UPLOAD_PARSER_FACTORY, Arc::new(AxumUploadParser));
    registry.bond(LOGGER, logger.clone());
    let explicit = UploadOptions {
        types: vec!["text/html".to_owned()],
        ..UploadOptions::new("photo")
    };
    assert!(matches!(
        receive_uploads(&registry, explicit.clone()),
        Err(ReceiveUploadsError::ActiveTypeListed { media_type, message }) if media_type == "text/html" && message.contains("receiveUploads() lists text/html")
    ));
    let denied = receive_uploads(&registry, UploadOptions::new("photo")).unwrap();
    let allowed = receive_uploads(
        &registry,
        UploadOptions {
            allow_active_types: true,
            ..explicit
        },
    )
    .unwrap();
    let app = denied
        .mount(Router::new().route("/file", post(|| async { StatusCode::CREATED })))
        .merge(allowed.mount(Router::new().route(
            "/archive",
            post(
                |Extension(files): Extension<ParsedUploads>,
                 Extension(registry): Extension<Arc<Registry>>| async move {
                    let file = files.files().into_iter().next().unwrap();
                    let content = get_provider(&registry)
                        .unwrap()
                        .get_file(&file.id)
                        .await
                        .unwrap()
                        .unwrap();
                    send_upload(
                        content,
                        SendUploadOptions {
                            filename: Some(&file.filename),
                            mime_type: Some(&file.mimetype),
                            inline: true,
                            size: Some(file.size),
                        },
                    )
                },
            ),
        )))
        .layer(Extension(registry));
    for _ in 0..2 {
        let response = app
            .clone()
            .oneshot(request(
                "/file",
                &[file_part(
                    "photo",
                    "rust-doc.html",
                    "text/html; charset=utf-8",
                    "rust document",
                )],
            ))
            .await
            .unwrap();
        assert_eq!(
            read(response).await,
            (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                json!({"error":"Files of type text/html cannot be uploaded.","errorKey":"uploads.error.fileTypeBlocked"})
            )
        );
    }
    assert_eq!(storage.calls.load(Ordering::SeqCst), 0);
    assert_eq!(*logger.0.lock().unwrap(), [Level::Warn, Level::Debug]);
    let response = app
        .oneshot(request(
            "/archive",
            &[file_part(
                "photo",
                "rust-doc.html",
                "text/html",
                "rust document",
            )],
        ))
        .await
        .unwrap();
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/octet-stream"
    );
    assert!(
        response.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("attachment;")
    );
    assert_eq!(
        to_bytes(response.into_body(), 4096).await.unwrap(),
        "rust document"
    );
    assert_eq!(storage.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn explicit_upload_discard_forgets_successes_and_retries_failed_deletions() {
    let store = Arc::new(Storage::default());
    store.fail_next_delete.store(true, Ordering::SeqCst);
    let app = mounted(
        Router::new().route(
            "/file",
            post(|Extension(files): Extension<ParsedUploads>| async move {
                assert_eq!(files.files().len(), 1);
                files.discard().await;
                assert_eq!(files.files().len(), 1);
                files.discard().await;
                assert!(files.files_for("photo").is_empty());
                StatusCode::UNPROCESSABLE_ENTITY
            }),
        ),
        store.clone(),
        UploadOptions::new("photo"),
    );
    let response = app
        .oneshot(request(
            "/file",
            &[file_part(
                "photo",
                "rust-abandoned.txt",
                "text/plain",
                "rust document",
            )],
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        *store.deletions.lock().unwrap(),
        ["rust-file-0", "rust-file-0"]
    );
    assert!(store.files.lock().unwrap().is_empty());
}

#[tokio::test]
async fn storage_policy_refusals_return_checked_status_and_translated_details() {
    assert!(
        UploadRefusal::new("rust.upload.policy", "Unactionable response")
            .with_status(StatusCode::INTERNAL_SERVER_ERROR)
            .is_err()
    );
    let store = Arc::new(Storage::default());
    *store.refusal.lock().unwrap() = Some(
        UploadRefusal::new(
            "rust.upload.policy",
            "{{name}} requires {{count}} declarations.",
        )
        .with_status(StatusCode::UNPROCESSABLE_ENTITY)
        .unwrap()
        .with_value("name", RefusalValue::Text("rust-fixture".to_owned()))
        .with_value("count", RefusalValue::Number(2.into())),
    );
    let app = mounted(
        Router::new().route("/file", post(|| async { StatusCode::CREATED })),
        store.clone(),
        UploadOptions::new("photo"),
    );
    let response = app
        .oneshot(request(
            "/file",
            &[file_part(
                "photo",
                "rust-policy.txt",
                "text/plain",
                "rust document",
            )],
        ))
        .await
        .unwrap();
    assert_eq!(
        read(response).await,
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({
                "error": "rust-fixture requires 2 declarations.",
                "errorKey": "rust.upload.policy"
            })
        )
    );
    assert!(store.files.lock().unwrap().is_empty());
}

#[tokio::test]
async fn upload_request_helpers_keep_only_failed_discards_and_handle_missing_parts() {
    let absent = axum::http::Extensions::new();
    assert!(get_uploads(&absent, None).is_empty());
    discard_uploads(&absent).await;

    let store = Arc::new(Storage::default());
    store.fail_next_delete.store(true, Ordering::SeqCst);
    let app = mounted(
        Router::new().route(
            "/file",
            post(|request: Request<Body>| async move {
                assert_eq!(get_uploads(request.extensions(), Some("photo")).len(), 3);
                assert!(get_uploads(request.extensions(), Some("document")).is_empty());
                discard_uploads(request.extensions()).await;
                let remaining = get_uploads(request.extensions(), None);
                assert_eq!(remaining.len(), 1);
                assert_eq!(remaining[0].id, "rust-file-0");
                discard_uploads(request.extensions()).await;
                assert!(get_uploads(request.extensions(), None).is_empty());
                StatusCode::OK
            }),
        ),
        store.clone(),
        UploadOptions {
            max_files: 3,
            ..UploadOptions::new("photo")
        },
    );
    let response = app
        .oneshot(request(
            "/file",
            &[
                file_part("photo", "rust-first.txt", "text/plain", "rust upload 1"),
                file_part("photo", "rust-second.txt", "text/plain", "rust upload 2"),
                file_part("photo", "rust-third.txt", "text/plain", "rust upload 3"),
            ],
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        *store.deletions.lock().unwrap(),
        ["rust-file-0", "rust-file-1", "rust-file-2", "rust-file-0"]
    );
    assert!(store.files.lock().unwrap().is_empty());
}

#[tokio::test]
async fn upload_handler_panics_clean_up_and_handler_disconnects_preserve_owned_files() {
    async fn fails() -> StatusCode {
        panic!("rust upload handler test failure");
    }
    let store = Arc::new(Storage::default());
    let entered = Arc::new(Notify::new());
    let disconnect = {
        let entered = entered.clone();
        move || {
            let entered = entered.clone();
            async move {
                entered.notify_one();
                std::future::pending::<StatusCode>().await
            }
        }
    };
    let app = mounted(
        Router::new()
            .route("/panic", post(fails))
            .route("/disconnect", post(disconnect)),
        store.clone(),
        UploadOptions::new("photo"),
    );
    let file = file_part("photo", "rust-handler.txt", "text/plain", "rust upload");
    let response = app
        .clone()
        .oneshot(request("/panic", std::slice::from_ref(&file)))
        .await
        .unwrap();
    assert_eq!(
        read(response).await,
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({
                "error": "Something went wrong.", "errorKey": "middleware.error.internalServerError"
            })
        )
    );
    assert!(store.files.lock().unwrap().is_empty());

    let running = tokio::spawn(app.oneshot(request("/disconnect", &[file])));
    timeout(Duration::from_secs(2), entered.notified())
        .await
        .unwrap();
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());
    assert_eq!(store.files.lock().unwrap()["rust-file-1"], b"rust upload");
    assert_eq!(*store.deletions.lock().unwrap(), ["rust-file-0"]);
}

#[tokio::test]
async fn multipart_limits_refuse_bad_requests_and_roll_back_previous_files() {
    let store = Arc::new(Storage::default());
    let app = mounted(
        Router::new().route(
            "/file",
            post(|| async {
                panic!("a refused upload reached the handler");
                #[allow(unreachable_code)]
                StatusCode::OK
            }),
        ),
        Arc::clone(&store),
        UploadOptions {
            max_field_bytes: 5,
            max_fields: 1,
            max_file_bytes: 5,
            types: vec!["image/*".to_owned()],
            ..UploadOptions::new("photo")
        },
    );
    let outline = file_part("photo", "rust-first.png", "image/png", "first");
    let valid_path = "/file";
    let fixtures = [
        (
            request(valid_path, &[]),
            StatusCode::BAD_REQUEST,
            "middleware.error.fileMissing",
        ),
        (
            request(
                valid_path,
                &[file_part("other", "rust-file.png", "image/png", "first")],
            ),
            StatusCode::BAD_REQUEST,
            "middleware.error.unexpectedFile",
        ),
        (
            request(
                valid_path,
                &[file_part("photo", "rust-file.txt", "text/plain", "first")],
            ),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "middleware.error.fileTypeNotAllowed",
        ),
        (
            request(
                valid_path,
                &[file_part("photo", "rust-big.png", "image/png", "bigger")],
            ),
            StatusCode::PAYLOAD_TOO_LARGE,
            "middleware.error.fileTooLarge",
        ),
        (
            request(valid_path, &[outline.clone(), outline.clone()]),
            StatusCode::PAYLOAD_TOO_LARGE,
            "middleware.error.tooManyFiles",
        ),
        (
            request(valid_path, &[outline, text_part("label", "longer")]),
            StatusCode::PAYLOAD_TOO_LARGE,
            "middleware.error.payloadTooLarge",
        ),
        (
            Request::post(valid_path)
                .header(header::CONTENT_TYPE, "multipart/form-data")
                .body(Body::empty())
                .unwrap(),
            StatusCode::BAD_REQUEST,
            "middleware.error.badRequest",
        ),
        (
            Request::post(valid_path)
                .header(header::CONTENT_TYPE, "text/plain")
                .body(Body::from("rust-file"))
                .unwrap(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "middleware.error.notMultipart",
        ),
    ];
    for (request, status, key) in fixtures {
        let (actual, error) = read(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!((actual, error["errorKey"].as_str()), (status, Some(key)));
        assert!(store.files.lock().unwrap().is_empty());
    }
    assert_eq!(
        *store.deletions.lock().unwrap(),
        ["rust-file-1", "rust-file-2"]
    );
    assert!(accepts_type(
        &[" IMAGE/* ".to_owned()],
        "Image/PNG; charset=x"
    ));
    assert_eq!(format_byte_limit(11 * 1024 + 512), "11.5 KB");
}

#[tokio::test]
async fn multipart_failed_handlers_remove_only_unclaimed_files() {
    let store = Arc::new(Storage::default());
    let app = mounted(
        Router::new().route(
            "/file",
            post(|Extension(files): Extension<ParsedUploads>| async move {
                assert_eq!(files.files().len(), 2);
                assert!(files.forget("rust-file-0").is_some());
                StatusCode::CONFLICT
            }),
        ),
        Arc::clone(&store),
        UploadOptions {
            max_files: 2,
            ..UploadOptions::new("photo")
        },
    );
    let response = app
        .oneshot(request(
            "/file",
            &[
                file_part("photo", "rust-1", "text/plain", "first"),
                file_part("photo", "rust-2", "text/plain", "second"),
            ],
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(*store.deletions.lock().unwrap(), ["rust-file-1"]);
    assert_eq!(
        store
            .files
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>(),
        ["rust-file-0"]
    );
}

#[tokio::test]
async fn dropping_a_multipart_request_signals_the_inflight_provider_to_abort() {
    let store = Arc::new(Storage::default());
    let app = mounted(
        Router::new().route("/file", post(|| async { StatusCode::OK })),
        Arc::clone(&store),
        UploadOptions::new("photo"),
    );
    let part = file_part("photo", "rust-file.txt", "text/plain", "incomplete");
    let chunks = futures_util::stream::iter([Ok::<_, std::io::Error>(Bytes::from(part))])
        .chain(futures_util::stream::pending());
    let request = Request::post("/file")
        .header(header::CONTENT_TYPE, CONTENT_TYPE)
        .body(Body::from_stream(chunks))
        .unwrap();
    let running = tokio::spawn(app.oneshot(request));
    timeout(Duration::from_secs(2), store.started.notified())
        .await
        .unwrap();
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());
    timeout(Duration::from_secs(2), store.cancelled.notified())
        .await
        .unwrap();
    assert!(store.files.lock().unwrap().is_empty());
}
