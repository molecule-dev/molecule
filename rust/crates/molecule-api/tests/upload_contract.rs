use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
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
use molecule_api::middleware::body::BodyParser;
use molecule_api::middleware::upload::{
    AxumUploadParser, ParsedUploads, UPLOAD_PARSER_FACTORY, UploadFields, UploadOptions,
    accepts_type, create_upload_parser, format_byte_limit,
};
use molecule_api::uploads::{
    FileStream, UPLOADS, Upload, UploadError, UploadProvider, UploadedFile,
};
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
    started: Notify,
    cancelled: Notify,
}

#[async_trait]
impl UploadProvider for Storage {
    async fn upload(&self, mut upload: Upload) -> Result<UploadedFile, UploadError> {
        let count = self.calls.fetch_add(1, Ordering::SeqCst);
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

    async fn get_file(&self, _id: &str) -> Result<Option<FileStream>, UploadError> {
        Ok(None)
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        self.deletions.lock().unwrap().push(id.to_owned());
        self.files.lock().unwrap().remove(id);
        Ok(())
    }

    async fn ping(&self) -> Result<(), UploadError> {
        Ok(())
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
                "fields":{"label":"last"}, "files":[{"id":"rust-file-0","fieldname":"photo","filename":"rust-file.txt","encoding":"7bit","mimetype":"text/plain","size":5,"uploaded":true,"location":null}]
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
