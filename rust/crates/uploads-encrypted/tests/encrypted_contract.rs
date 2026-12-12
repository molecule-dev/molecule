use std::{
    fs, io,
    num::NonZeroU64,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Extension, Router,
    body::{Body, Bytes},
    http::{Request, StatusCode, header},
    routing::post,
};
use futures_util::stream;
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User},
    bond::Registry,
    encryption::ENCRYPTION,
    middleware::upload::{
        AxumUploadParser, ParsedUploads, UPLOAD_PARSER_FACTORY, UploadOptions, create_upload_parser,
    },
    secrets::SecretValue,
    uploads::{FileStream, UPLOADS, Upload, UploadError, UploadProvider},
};
use molecule_api_encryption_aes::{Aes, Config as AesConfig};
use molecule_api_uploads_encrypted::{Config, Encrypted, EncryptedId, encode_id, parse_id};
use molecule_api_uploads_filesystem::Filesystem;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::mpsc,
};
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn encrypted_uploads_stream_through_aes_and_validate_context_and_tampering() {
    let scratch = Temp::new();
    let registry = Arc::new(Registry::default());
    let disk = Arc::new(
        Filesystem::open(scratch.0.join("rust-disk"), limit())
            .await
            .unwrap(),
    );
    let encryption = Encrypted::new(
        disk.clone(),
        &registry,
        Config {
            context: Some(Arc::new(|metadata| {
                format!("{}:{}", metadata.fieldname, metadata.filename)
            })),
            chunk_bytes: Some(4096),
            ..Config::default()
        },
    );
    assert_eq!(
        encryption
            .upload(upload(Box::pin(&b"rust sample"[..])))
            .await
            .unwrap_err(),
        UploadError::EncryptionUnavailable
    );
    registry.bond(
        ENCRYPTION,
        Arc::new(Aes::new(AesConfig::new(fixture_key())).unwrap()),
    );
    let phrase = b"rust fixture secret-free media ";
    let original = phrase.repeat(1500);
    let object = encryption
        .upload(upload(Box::pin(io::Cursor::new(original.clone()))))
        .await
        .unwrap();
    let decoded = parse_id(&object.id).unwrap();
    assert_eq!(decoded.context, "rust-upload:rust-fixture.txt");
    assert!(object.uploaded);
    assert_eq!(object.filename, "rust-fixture.txt");
    assert!(object.size > original.len() as u64);
    let path = disk.upload_path().join(&decoded.inner_id);
    let ciphertext = fs::read(&path).unwrap();
    assert!(
        !ciphertext
            .windows(phrase.len())
            .any(|sample| sample == phrase)
    );
    assert_eq!(ciphertext.len() as u64, object.size);
    assert_eq!(
        encryption.head_exists(&object.id).await.unwrap(),
        Some(true)
    );
    assert!(matches!(
        encryption
            .get_file_for(&object.id, Some("rust-different"))
            .await,
        Err(UploadError::EncryptionContextMismatch)
    ));
    let read = encryption
        .get_file_for(&object.id, Some(&decoded.context))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(extract(read).await.unwrap(), original);

    let forged = encode_id("rust-forged", &decoded.inner_id).unwrap();
    let mut plaintext = encryption.get_file(&forged).await.unwrap().unwrap();
    let mut buffer = [0u8; 32];
    assert_eq!(
        plaintext.read(&mut buffer).await.unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    let mut modified = ciphertext.clone();
    modified[70] ^= 0x40;
    fs::write(&path, modified).unwrap();
    assert_eq!(
        extract(encryption.get_file(&object.id).await.unwrap().unwrap())
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    fs::write(&path, &ciphertext[..ciphertext.len() - 5]).unwrap();
    assert_eq!(
        extract(encryption.get_file(&object.id).await.unwrap().unwrap())
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    encryption.delete_file(&object.id).await.unwrap();
    assert!(encryption.get_file(&object.id).await.unwrap().is_none());

    let legacy = disk
        .upload(upload(Box::pin(&b"rust legacy plaintext"[..])))
        .await
        .unwrap();
    let data = encryption
        .get_file_for(&legacy.id, Some("any legacy context"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(extract(data).await.unwrap(), b"rust legacy plaintext");
    encryption.delete_file(&legacy.id).await.unwrap();
    assert!(encryption.get_file(&legacy.id).await.unwrap().is_none());
}

#[tokio::test]
async fn encrypted_uploads_refuse_invalid_providers_and_cancel_partial_ciphertext() {
    let scratch = Temp::new();
    let registry = Arc::new(Registry::default());
    let root = scratch.0.join("rust-disk");
    let disk = Arc::new(Filesystem::open(&root, limit()).await.unwrap());
    let cipher = Arc::new(Aes::new(AesConfig::new(fixture_key())).unwrap());
    let field_only = Arc::new(Aes::webcrypto(fixture_key(), None, Vec::new()).unwrap());
    let wrong = Encrypted::new(
        disk.clone(),
        &registry,
        Config {
            encryption: Some(field_only),
            ..Config::default()
        },
    );
    assert_eq!(
        wrong
            .upload(upload(Box::pin(&b"rust fixture"[..])))
            .await
            .unwrap_err(),
        UploadError::EncryptionUnavailable
    );
    let wrong_context = Encrypted::new(
        disk.clone(),
        &registry,
        Config {
            context: Some(Arc::new(|_| String::new())),
            encryption: Some(cipher.clone()),
            ..Config::default()
        },
    );
    assert_eq!(
        wrong_context
            .upload(upload(Box::pin(&b"rust fixture"[..])))
            .await
            .unwrap_err(),
        UploadError::InvalidEncryptionContext
    );

    let encrypted = Arc::new(Encrypted::new(
        disk,
        &registry,
        Config {
            encryption: Some(cipher),
            chunk_bytes: Some(4096),
            ..Config::default()
        },
    ));
    let (mut source, reader) = tokio::io::duplex(4096);
    let input = upload(Box::pin(reader));
    let cancel = input.cancel.clone();
    let task = {
        let encrypted = encrypted.clone();
        tokio::spawn(async move { encrypted.upload(input).await })
    };
    source.write_all(&[b'r'; 4096]).await.unwrap();
    cancel.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.unwrap_err(), UploadError::Aborted);
    assert_eq!(fs::read_dir(root).unwrap().count(), 1);

    let fixture = EncryptedId {
        context: "rust".into(),
        inner_id: "rust.file".into(),
    };
    assert_eq!(
        encode_id(&fixture.context, &fixture.inner_id).as_deref(),
        Some("enc1.cnVzdA.rust.file")
    );
    assert_eq!(parse_id("enc1.cnVzdA.rust.file"), Some(fixture));
    assert!(parse_id("enc1.!.rust").is_none());
    assert!(parse_id("enc1.cnVzdA.").is_none());
}

#[tokio::test]
async fn encrypted_uploads_emit_only_safe_failure_classifications() {
    let scratch = Temp::new();
    let registry = Arc::new(Registry::default());
    let disk = Arc::new(
        Filesystem::open(scratch.0.join("rust-disk"), limit())
            .await
            .unwrap(),
    );
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(CaptureFailures(sender)));
    let provider = Encrypted::new(disk.clone(), &registry, Config::default());
    assert_eq!(
        provider
            .upload(upload(Box::pin(&b"rust fixture contents"[..])))
            .await
            .unwrap_err(),
        UploadError::EncryptionUnavailable
    );
    assert_failure(&mut events, "upload", "EncryptionUnavailableError", None).await;

    registry.bond(
        ENCRYPTION,
        Arc::new(Aes::new(AesConfig::new(fixture_key())).unwrap()),
    );
    let invalid = Encrypted::new(
        disk,
        &registry,
        Config {
            chunk_bytes: Some(1),
            ..Config::default()
        },
    );
    assert_eq!(
        invalid
            .upload(upload(Box::pin(&b"rust fixture contents"[..])))
            .await
            .unwrap_err(),
        UploadError::Unavailable
    );
    assert_failure(
        &mut events,
        "encrypt",
        "EncryptionStreamError",
        Some("internal"),
    )
    .await;

    let stored = provider
        .upload(upload(Box::pin(&b"rust fixture contents"[..])))
        .await
        .unwrap();
    let stored_id = parse_id(&stored.id).unwrap();
    let wrong_context = encode_id("rust-other-fixture-context", &stored_id.inner_id).unwrap();
    let stream = provider.get_file(&wrong_context).await.unwrap().unwrap();
    assert_eq!(
        extract(stream).await.unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert_failure(
        &mut events,
        "decrypt",
        "EncryptionStreamError",
        Some("auth"),
    )
    .await;
}

#[tokio::test]
async fn encrypted_multipart_limits_and_incomplete_requests_discard_staged_files() {
    let scratch = Temp::new();
    let disk = Arc::new(
        Filesystem::open(scratch.0.join("rust-disk"), limit())
            .await
            .unwrap(),
    );
    let registry = Arc::new(Registry::default());
    registry.bond(
        ENCRYPTION,
        Arc::new(Aes::new(AesConfig::new(fixture_key())).unwrap()),
    );
    let encrypted = Arc::new(Encrypted::new(
        disk.clone(),
        &registry,
        Config {
            chunk_bytes: Some(4096),
            ..Config::default()
        },
    ));
    registry.bond(UPLOADS, encrypted.clone());
    registry.bond(UPLOAD_PARSER_FACTORY, Arc::new(AxumUploadParser));
    let app = create_upload_parser(
        &registry,
        UploadOptions {
            max_file_bytes: 6 * 1024,
            ..UploadOptions::new("rust-upload")
        },
    )
    .unwrap()
    .mount(Router::new().route(
        "/rust-file",
        post(|Extension(upload): Extension<ParsedUploads>| async move {
            (StatusCode::CREATED, upload.files()[0].id.clone())
        }),
    ))
    .layer(Extension(registry));

    let request = |complete, extra| {
        let mut chunks = vec![
            Bytes::from_static(b"--rust-encrypted\r\nContent-Disposition: form-data; name=\"rust-upload\"; filename=\"rust-part.txt\"\r\nContent-Type: text/plain\r\n\r\n"),
            Bytes::from(vec![b'r'; 5 * 1024]),
        ];
        if extra {
            chunks.push(Bytes::from(vec![b'r'; 2 * 1024]));
        }
        if complete {
            chunks.push(Bytes::from_static(b"\r\n--rust-encrypted--\r\n"));
        }
        Request::post("/rust-file")
            .header(
                header::CONTENT_TYPE,
                "multipart/form-data; boundary=rust-encrypted",
            )
            .body(Body::from_stream(stream::iter(
                chunks.into_iter().map(Ok::<_, io::Error>),
            )))
            .unwrap()
    };

    for (input, expected) in [
        (request(true, true), StatusCode::PAYLOAD_TOO_LARGE),
        (request(false, false), StatusCode::BAD_REQUEST),
    ] {
        let result = app.clone().oneshot(input).await.unwrap();
        assert_eq!(result.status(), expected);
        assert_eq!(fs::read_dir(disk.upload_path()).unwrap().count(), 1);
    }
    let result = app.oneshot(request(true, false)).await.unwrap();
    assert_eq!(result.status(), StatusCode::CREATED);
    let body = axum::body::to_bytes(result.into_body(), 1024)
        .await
        .unwrap();
    let id = std::str::from_utf8(&body).unwrap();
    assert!(parse_id(id).is_some());
    assert_eq!(encrypted.head_exists(id).await.unwrap(), Some(true));
    encrypted.delete_file(id).await.unwrap();
    assert_eq!(fs::read_dir(disk.upload_path()).unwrap().count(), 1);
}

#[tokio::test]
#[ignore = "requires the published encrypted uploads, AES and filesystem packages"]
async fn encrypted_objects_are_readable_in_both_native_and_published_providers() {
    let modules = std::env::var_os("MOLECULE_TEST_ENCRYPTED_UPLOADS_NODE_MODULES")
        .expect("configure the published uploads fixture packages");
    let scratch = Temp::new();
    let disk = Arc::new(
        Filesystem::open(scratch.0.join("rust-disk"), limit())
            .await
            .unwrap(),
    );
    let root = disk.upload_path().to_owned();
    let registry = Arc::new(Registry::default());
    let key = std::env::var("ENCRYPTION_KEY").map_or_else(|_| fixture_key(), SecretValue::new);
    let cipher = Arc::new(Aes::new(AesConfig::new(key.clone())).expect("initialize AES fixture"));
    let encrypted = Encrypted::new(
        disk,
        &registry,
        Config {
            encryption: Some(cipher),
            chunk_bytes: Some(4096),
            ..Config::default()
        },
    );
    let rust_input = "rust-native-stream-💡".repeat(750).into_bytes();
    let native = encrypted
        .upload(upload(Box::pin(io::Cursor::new(rust_input))))
        .await
        .unwrap();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/encrypted-uploads-reference.mjs");
    let result = tokio::time::timeout(
        Duration::from_secs(15),
        Command::new("node")
            .kill_on_drop(true)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("FILE_UPLOAD_PATH", root)
            .env("ENCRYPTION_KEY", key.expose())
            .arg(fixture)
            .arg(modules)
            .arg(&native.id)
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        result.status.success(),
        "published encrypted upload cross-check failed"
    );
    let output = String::from_utf8(result.stdout).unwrap();
    let published_id = output.trim();
    assert_eq!(parse_id(published_id).unwrap().context, "rust-upload");
    let data = encrypted
        .get_file_for(published_id, Some("rust-upload"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        extract(data).await.unwrap(),
        "rust-published-stream-📦".repeat(750).as_bytes()
    );
    assert_eq!(
        encrypted.head_exists(&native.id).await.unwrap(),
        Some(false)
    );
    encrypted.delete_file(published_id).await.unwrap();
    assert_eq!(
        encrypted.head_exists(published_id).await.unwrap(),
        Some(false)
    );
}

struct CaptureFailures(mpsc::UnboundedSender<Event>);

#[async_trait]
impl Analytics for CaptureFailures {
    async fn identify(&self, _: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.send(event).unwrap();
        Ok(())
    }

    async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

async fn assert_failure(
    events: &mut mpsc::UnboundedReceiver<Event>,
    operation: &str,
    name: &str,
    detail: Option<&str>,
) {
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.name, "bond.failure");
    assert!(event.user_id.is_none());
    assert!(event.anonymous_id.is_none());
    let properties = event.properties.unwrap();
    assert_eq!(properties.len(), 3 + usize::from(detail.is_some()));
    assert_eq!(properties["bond"], "uploads-encrypted");
    assert_eq!(properties["operation"], operation);
    assert_eq!(properties["errorName"], name);
    assert_eq!(
        properties.get("detail").and_then(|value| value.as_str()),
        detail
    );
}

fn upload(stream: FileStream) -> Upload {
    Upload {
        stream,
        fieldname: "rust-upload".into(),
        filename: Some("rust-fixture.txt".into()),
        encoding: "7bit".into(),
        mime_type: "text/plain".into(),
        allow_active_types: false,
        cancel: CancellationToken::new(),
    }
}

fn fixture_key() -> SecretValue {
    SecretValue::new("01".repeat(32))
}

async fn extract(mut stream: FileStream) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).await?;
    Ok(bytes)
}

fn limit() -> NonZeroU64 {
    NonZeroU64::new(1024 * 1024).unwrap()
}

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-encrypted-upload-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
