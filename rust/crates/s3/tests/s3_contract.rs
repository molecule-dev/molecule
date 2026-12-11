use std::io::{Cursor, Write};
use std::num::{NonZeroU32, NonZeroUsize};
use std::panic::{AssertUnwindSafe, resume_unwind};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use aws_sdk_s3::Client;
use aws_sdk_s3::config::Credentials;
use aws_sdk_s3::types::{
    DefaultRetention, Delete, ObjectIdentifier, ObjectLockConfiguration, ObjectLockEnabled,
    ObjectLockRetentionMode, ObjectLockRule, StorageClass,
};
use bytes::Bytes;
use chrono::Utc;
use futures_util::{FutureExt, StreamExt};
use molecule_api::deploy_target::{
    DeployContext, DeployError, DeployTarget, File, Id, Manifest, Origin, Phase, Progress, Request,
    Routing, SitePath, UnmatchedPaths,
};
use molecule_api::secrets::Definitions;
use molecule_api::uploads::{SendUploadOptions, Upload, UploadError, UploadProvider, send_upload};
use molecule_api_s3::{
    BucketProtection, BucketVersioning, ChecksumPolicy, Connection, DEFAULT_SITE_PREFIX,
    ObjectLock, ObjectRetention, RetentionMode, S3Error, StaticSite, UploadOptions, Uploads,
    content_type_for,
};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

struct Fixture {
    client: Client,
    bucket: String,
    prefix: String,
    public_url: Url,
}

impl Fixture {
    async fn create() -> Self {
        Self::create_with_lock(false).await
    }

    async fn create_with_lock(lock: bool) -> Self {
        let endpoint =
            std::env::var("MOLECULE_TEST_MINIO_URL").expect("set isolated MinIO endpoint");
        let endpoint = Url::parse(&endpoint).unwrap_or_else(|_| panic!("invalid MinIO endpoint"));
        assert_eq!(
            endpoint.host_str(),
            Some("127.0.0.1"),
            "use a loopback MinIO endpoint"
        );
        let key =
            std::env::var("MOLECULE_TEST_MINIO_ACCESS_KEY").expect("set local MinIO access key");
        let secret =
            std::env::var("MOLECULE_TEST_MINIO_SECRET_KEY").expect("set local MinIO secret key");
        let client = Connection {
            endpoint: Some(endpoint.clone()),
            region: "us-east-1".to_owned(),
            credentials: Credentials::new(key, secret, None, None, "rust-minio-fixture"),
            force_path_style: true,
        }
        .open()
        .unwrap();
        let bucket = format!("rust-{}", Uuid::new_v4().simple());
        client
            .create_bucket()
            .bucket(&bucket)
            .set_object_lock_enabled_for_bucket(lock.then_some(true))
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not create fixture bucket"));
        let prefix = format!("rust-{}/", Uuid::new_v4().simple());
        let public_url = endpoint.join(&format!("/{bucket}/")).unwrap();
        Self {
            client,
            bucket,
            prefix,
            public_url,
        }
    }

    async fn drop_bucket(self) {
        self.client
            .delete_bucket()
            .bucket(self.bucket)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not delete empty fixture bucket"));
    }
}

fn upload(bytes: &[u8], mime_type: &str) -> Upload {
    Upload {
        stream: Box::pin(Cursor::new(bytes.to_vec())),
        fieldname: "file".to_owned(),
        filename: Some("rust-fixture.txt".to_owned()),
        encoding: "binary".to_owned(),
        mime_type: mime_type.to_owned(),
        allow_active_types: false,
        cancel: CancellationToken::new(),
    }
}

#[test]
fn upload_content_and_deployment_paths_fail_closed() {
    for path in [
        "//index.html",
        "/../index.html",
        "/docs/",
        "/docs\\bad",
        "/docs/./file",
        "index.html",
    ] {
        assert!(SitePath::new(path).is_err());
    }
    assert!(SitePath::new("/docs/rust-ü.html").is_ok());
    for content in [
        "Text/HTML; charset=utf-8",
        "text/jscript",
        "application/atom+xml",
    ] {
        assert!(molecule_api::uploads::is_active_type(content));
    }
    assert!(!molecule_api::uploads::is_active_type("text/plain"));
}

#[tokio::test]
async fn upload_environment_configures_positive_timeouts_and_preserves_defaults() {
    const CHILD: &str = "MOLECULE_RUST_S3_TIMEOUT_CONTRACT_CHILD";
    if let Some(case) = std::env::var_os(CHILD) {
        let store = Uploads::from_environment(
            "rust-timeout-fixture/".to_owned(),
            NonZeroUsize::new(1024).unwrap(),
        )
        .unwrap();
        assert_eq!(store.bucket(), "rust-timeout-fixture");
        let sdk = store.client().config();
        let timeouts = sdk.timeout_config().unwrap();
        let (connect, read) = if case == "custom" {
            (
                Duration::from_millis(2_000),
                Duration::from_micros(5_000_500),
            )
        } else {
            (Duration::from_secs(10), Duration::from_secs(60))
        };
        assert_eq!(timeouts.connect_timeout(), Some(connect));
        assert_eq!(timeouts.read_timeout(), Some(read));
        assert_eq!(sdk.retry_config().unwrap().max_attempts(), 3);
        return;
    }
    for (case, connect, read) in [
        ("custom", "0x7d0", " 5.0005e3 "),
        ("defaults", "Infinity", "-1"),
    ] {
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "upload_environment_configures_positive_timeouts_and_preserves_defaults",
            ])
            .env_clear()
            .env(CHILD, case)
            .env("AWS_S3_BUCKET", "rust-timeout-fixture")
            .env("AWS_ACCESS_KEY_ID", "rust-synthetic-access")
            .env("AWS_SECRET_ACCESS_KEY", "rust-synthetic-secret")
            .env("AWS_S3_CONNECTION_TIMEOUT_MS", connect)
            .env("AWS_S3_SOCKET_TIMEOUT_MS", read)
            .output()
            .unwrap();
        assert!(child.status.success(), "timeout configuration case {case}");
    }
}

#[tokio::test]
#[ignore = "requires isolated loopback MinIO to verify the SDK credential provider chain"]
async fn minio_live_upload_credentials_follow_aws_profile_and_environment_precedence() {
    const CHILD: &str = "MOLECULE_RUST_S3_CREDENTIAL_CHAIN_CHILD";
    const PROFILE: &str = "rust-minio-fixture";
    if let Some(case) = std::env::var_os(CHILD) {
        let store = Uploads::from_environment(
            "rust-credentials-fixture/".to_owned(),
            NonZeroUsize::new(1024).unwrap(),
        )
        .unwrap();
        if case == "profile" {
            store.ping().await.unwrap();
        } else {
            assert_eq!(store.ping().await, Err(UploadError::Unavailable));
        }
        return;
    }

    let fixture = Fixture::create().await;
    let configuration = tempfile::tempdir().unwrap();
    let mut credentials = tempfile::NamedTempFile::new_in(configuration.path()).unwrap();
    let access = std::env::var("MOLECULE_TEST_MINIO_ACCESS_KEY").unwrap();
    let secret = std::env::var("MOLECULE_TEST_MINIO_SECRET_KEY").unwrap();
    writeln!(
        credentials,
        "[{PROFILE}]\naws_access_key_id = {access}\naws_secret_access_key = {secret}"
    )
    .unwrap();
    let endpoint = std::env::var_os("MOLECULE_TEST_MINIO_URL").unwrap();
    let mut success = true;
    for case in ["profile", "environment"] {
        let mut child = Command::new(std::env::current_exe().unwrap());
        child
            .args([
                "--exact",
                "minio_live_upload_credentials_follow_aws_profile_and_environment_precedence",
                "--ignored",
            ])
            .env_clear()
            .env(CHILD, case)
            .env("AWS_PROFILE", PROFILE)
            .env("AWS_SHARED_CREDENTIALS_FILE", credentials.path())
            .env("AWS_CONFIG_FILE", configuration.path().join("config"))
            .env("AWS_EC2_METADATA_DISABLED", "true")
            .env("AWS_S3_BUCKET", &fixture.bucket)
            .env("AWS_S3_ENDPOINT", &endpoint)
            .env("AWS_S3_FORCE_PATH_STYLE", "true");
        if case == "environment" {
            child
                .env("AWS_ACCESS_KEY_ID", "rust-invalid-fixture-access")
                .env("AWS_SECRET_ACCESS_KEY", "rust-invalid-fixture-secret");
        }
        success &= child.output().unwrap().status.success();
    }
    fixture.drop_bucket().await;
    assert!(
        success,
        "AWS profile and environment precedence fixture failed"
    );
}

#[tokio::test]
#[ignore = "requires an isolated loopback MinIO instance"]
async fn minio_live_upload_contract() {
    let fixture = Fixture::create().await;
    let store = Uploads::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        NonZeroUsize::new(32).unwrap(),
    )
    .unwrap();
    store.ping().await.unwrap();
    let protection = store.describe_bucket_protection().await.unwrap();
    assert_eq!(protection.versioning, BucketVersioning::Off);
    assert!(!protection.object_lock.enabled);
    assert_eq!(
        serde_json::to_value(&protection).unwrap()["versioning"],
        "off"
    );
    assert!(chrono::DateTime::parse_from_rfc3339(&protection.checked_at).is_ok());
    let minimum = protection.meets(RetentionMode::Governance, 1);
    assert!(!minimum.ok);
    assert_eq!(minimum.reasons.len(), 2);
    assert_eq!(
        store
            .upload(upload(b"rejected", "application/atom+xml"))
            .await
            .unwrap_err(),
        UploadError::RefusedType
    );
    assert_eq!(
        store
            .upload(upload(&[0; 33], "text/plain"))
            .await
            .unwrap_err(),
        UploadError::TooLarge
    );
    let cancelled = upload(b"cancelled", "text/plain");
    cancelled.cancel.cancel();
    assert_eq!(
        store.upload(cancelled).await.unwrap_err(),
        UploadError::Aborted
    );

    let contents = b"rust-fixture body";
    let saved = store.upload(upload(contents, "text/plain")).await.unwrap();
    assert!(saved.id.starts_with(&fixture.prefix));
    assert_eq!(saved.size, contents.len() as u64);
    assert_eq!(saved.filename, "rust-fixture.txt");
    let head = store.head_file(&saved.id).await.unwrap().unwrap();
    assert_eq!(head.bytes, saved.size);
    assert!(head.etag.is_some());
    let raw = fixture
        .client
        .head_object()
        .bucket(&fixture.bucket)
        .key(&saved.id)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not read fixture object headers"));
    assert_eq!(raw.content_disposition(), Some("attachment"));
    let mut stream = store.get_file(&saved.id).await.unwrap().unwrap();
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).await.unwrap();
    assert_eq!(bytes, contents);
    let stream = store.get_file(&saved.id).await.unwrap().unwrap();
    let response = send_upload(
        stream,
        SendUploadOptions {
            filename: Some(&saved.filename),
            inline: true,
            mime_type: Some(&saved.mimetype),
            size: Some(saved.size),
        },
    );
    assert_eq!(response.headers()["content-type"], "text/plain");
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    assert!(
        response.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .starts_with("inline;")
    );
    let mut stream = response.into_body().into_data_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        bytes.extend_from_slice(&chunk.unwrap());
    }
    assert_eq!(bytes, contents);
    assert!(store.get_file("../rust-fixture").await.unwrap().is_none());
    store.delete_file(&saved.id).await.unwrap();
    assert!(store.get_file(&saved.id).await.unwrap().is_none());
    multipart_upload_contract(&fixture).await;
    fixture.drop_bucket().await;

    let locked = Fixture::create_with_lock(true).await;
    let result = AssertUnwindSafe(protected_bucket_contract(&locked))
        .catch_unwind()
        .await;
    locked.drop_bucket().await;
    if let Err(error) = result {
        resume_unwind(error);
    }
}

#[tokio::test]
#[ignore = "requires isolated loopback MinIO and the published S3 uploads provider"]
async fn minio_live_published_upload_lookup_and_file_ids() {
    let fixture = Fixture::create().await;
    let capacity = NonZeroUsize::new(1024).unwrap();
    let store = Uploads::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        capacity,
    )
    .unwrap();
    let invalid = format!("{}00000000-0000-4000-0000-000000000000", fixture.prefix);
    let absent = format!("{}{}", fixture.prefix, Uuid::new_v4());
    let result = AssertUnwindSafe(async {
        fixture
            .client
            .put_object()
            .bucket(&fixture.bucket)
            .key(&invalid)
            .body(Bytes::from_static(b"rust-invalid-id-sentinel").into())
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not seed the isolated non-file object"));
        let saved = store
            .upload(upload(b"rust-native-upload", "text/plain"))
            .await
            .unwrap();
        assert_eq!(
            saved.location.as_deref(),
            Some(fixture.public_url.join(&saved.id).unwrap().as_str())
        );
        let head = store.head_file(&saved.id).await.unwrap().unwrap();
        assert!(store.get_file(&invalid).await.unwrap().is_none());
        assert!(store.head_file(&invalid).await.unwrap().is_none());
        store.delete_file(&invalid).await.unwrap();
        assert!(store.get_file(&absent).await.unwrap().is_none());
        assert!(store.head_file(&absent).await.unwrap().is_none());
        let missing = Uploads::new(
            fixture.client.clone(),
            format!("{}-absent", fixture.bucket),
            fixture.prefix.clone(),
            capacity,
        )
        .unwrap();
        assert_eq!(
            missing.head_file(&saved.id).await.unwrap_err(),
            UploadError::Unavailable
        );
        assert!(matches!(
            missing.get_file(&saved.id).await,
            Err(UploadError::Unavailable)
        ));

        let published = published_upload_lookup(json!({
            "bucket": fixture.bucket,
            "prefix": fixture.prefix,
            "saved": saved.id,
            "absent": absent,
            "invalid": invalid,
        }));
        assert_eq!(published["bytes"], head.bytes);
        assert_eq!(published["etag"].as_str(), head.etag.as_deref());
        assert_eq!(
            chrono::DateTime::parse_from_rfc3339(published["lastModified"].as_str().unwrap())
                .unwrap(),
            head.last_modified.unwrap()
        );
        assert!(store.head_file(&saved.id).await.unwrap().is_none());
        let published_id = published["id"].as_str().unwrap();
        assert_eq!(
            published["location"].as_str(),
            Some(fixture.public_url.join(published_id).unwrap().as_str())
        );
        let mut body = store.get_file(published_id).await.unwrap().unwrap();
        let mut contents = Vec::new();
        body.read_to_end(&mut contents).await.unwrap();
        assert_eq!(contents, b"rust-published-upload");
        store.delete_file(published_id).await.unwrap();
        assert!(store.head_file(published_id).await.unwrap().is_none());
        let remaining = fixture
            .client
            .list_objects_v2()
            .bucket(&fixture.bucket)
            .prefix(&fixture.prefix)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not inspect the isolated upload namespace"));
        assert_eq!(remaining.contents().len(), 1);
        assert_eq!(remaining.contents()[0].key(), Some(invalid.as_str()));
    })
    .catch_unwind()
    .await;
    let remaining = fixture
        .client
        .list_objects_v2()
        .bucket(&fixture.bucket)
        .prefix(&fixture.prefix)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not inspect the isolated upload namespace for cleanup"));
    for key in remaining
        .contents()
        .iter()
        .filter_map(|object| object.key())
    {
        assert!(key.starts_with(&fixture.prefix));
        fixture
            .client
            .delete_object()
            .bucket(&fixture.bucket)
            .key(key)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not delete an isolated fixture object"));
    }
    fixture.drop_bucket().await;
    if let Err(failure) = result {
        resume_unwind(failure);
    }
}

fn published_upload_lookup(input: Value) -> Value {
    let node = std::env::var_os("MOLECULE_TEST_S3_UPLOADS_NODE").unwrap();
    let published = std::env::var_os("MOLECULE_TEST_S3_UPLOADS_JS_MODULE").unwrap();
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/uploads-s3-reference.mjs");
    let mut command = Command::new(node);
    command.env_clear().arg(source).arg(published);
    for name in [
        "MOLECULE_TEST_MINIO_URL",
        "MOLECULE_TEST_MINIO_ACCESS_KEY",
        "MOLECULE_TEST_MINIO_SECRET_KEY",
    ] {
        command.env(name, std::env::var_os(name).unwrap());
    }
    let mut process = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    process
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&input).unwrap())
        .unwrap();
    let output = process.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "published S3 uploads fixture failed"
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

async fn multipart_upload_contract(fixture: &Fixture) {
    let part_size = 6 * 1024 * 1024;
    let limit = part_size + 1;
    let invalid = Uploads::with_options(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        UploadOptions {
            max_bytes: NonZeroUsize::new(limit).unwrap(),
            part_size_bytes: NonZeroUsize::new(1024),
            storage_class: None,
        },
    );
    assert!(invalid.is_err());
    let store = Uploads::with_options(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        UploadOptions {
            max_bytes: NonZeroUsize::new(limit).unwrap(),
            part_size_bytes: NonZeroUsize::new(part_size),
            storage_class: Some(StorageClass::ReducedRedundancy),
        },
    )
    .unwrap();
    let small = store
        .upload(upload(b"rust-storage-class", "text/plain"))
        .await
        .unwrap();
    let small_object = fixture
        .client
        .head_object()
        .bucket(&fixture.bucket)
        .key(&small.id)
        .send()
        .await;
    store.delete_file(&small.id).await.unwrap();
    assert_eq!(
        small_object
            .unwrap_or_else(|_| panic!("could not verify single-object storage class"))
            .storage_class(),
        Some(&StorageClass::ReducedRedundancy),
    );
    let bytes = vec![b'r'; limit];
    let saved = store.upload(upload(&bytes, "text/plain")).await.unwrap();
    assert!(saved.id.starts_with(&fixture.prefix));
    assert_eq!(
        saved.location.as_deref(),
        Some(fixture.public_url.join(&saved.id).unwrap().as_str())
    );
    let metadata = store.head_file(&saved.id).await.unwrap().unwrap();
    let object = fixture
        .client
        .head_object()
        .bucket(&fixture.bucket)
        .key(&saved.id)
        .send()
        .await;
    let mut stream = store.get_file(&saved.id).await.unwrap().unwrap();
    let mut body = Vec::new();
    stream.read_to_end(&mut body).await.unwrap();
    store.delete_file(&saved.id).await.unwrap();
    assert_eq!(saved.size, limit as u64);
    assert_eq!(metadata.bytes, limit as u64);
    assert!(body == bytes);
    assert_eq!(
        object
            .unwrap_or_else(|_| panic!("could not verify multipart storage class"))
            .storage_class(),
        Some(&StorageClass::ReducedRedundancy),
    );
    assert!(
        metadata
            .etag
            .as_deref()
            .is_some_and(|etag| etag.trim_matches('"').ends_with("-2"))
    );

    let too_large = store
        .upload(upload(&vec![b'r'; limit + 1], "text/plain"))
        .await;
    assert!(matches!(too_large, Err(UploadError::TooLarge)));
    let pending = fixture
        .client
        .list_multipart_uploads()
        .bucket(&fixture.bucket)
        .prefix(&fixture.prefix)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not verify multipart fixture cleanup"));
    assert!(pending.uploads().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated Docker MinIO service"]
async fn minio_live_retention_is_applied_to_single_and_multipart_uploads() {
    let fixture = Fixture::create_with_lock(true).await;
    let result = AssertUnwindSafe(object_retention_contract(&fixture))
        .catch_unwind()
        .await;
    let versions = fixture
        .client
        .list_object_versions()
        .bucket(&fixture.bucket)
        .prefix(&fixture.prefix)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not list scoped locked fixture versions"));
    assert!(!versions.is_truncated().unwrap_or_default());
    let objects = versions
        .versions()
        .iter()
        .map(|version| (version.key(), version.version_id()));
    let markers = versions
        .delete_markers()
        .iter()
        .map(|marker| (marker.key(), marker.version_id()));
    for (key, version) in objects.chain(markers) {
        let key = key.unwrap();
        assert!(key.starts_with(&fixture.prefix));
        fixture
            .client
            .delete_object()
            .bucket(&fixture.bucket)
            .key(key)
            .version_id(version.unwrap())
            .bypass_governance_retention(true)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not remove scoped locked fixture version"));
    }
    fixture.drop_bucket().await;
    if let Err(error) = result {
        resume_unwind(error);
    }
}

async fn object_retention_contract(fixture: &Fixture) {
    let limit = 6 * 1024 * 1024;
    let store = Uploads::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        NonZeroUsize::new(limit).unwrap(),
    )
    .unwrap()
    .with_retention(ObjectRetention {
        mode: RetentionMode::Governance,
        days: NonZeroU32::MIN,
    })
    .unwrap();
    assert_eq!(
        store
            .describe_bucket_protection()
            .await
            .unwrap()
            .object_lock
            .mode,
        None,
    );
    for bytes in [b"rust-single-retention-fixture".to_vec(), vec![b'r'; limit]] {
        const DAY_MILLIS: i64 = 24 * 60 * 60 * 1_000;
        let before = Utc::now().timestamp_millis();
        let saved = store.upload(upload(&bytes, "text/plain")).await.unwrap();
        let after = Utc::now().timestamp_millis();
        assert!(saved.id.starts_with(&fixture.prefix));
        let stored = fixture
            .client
            .get_object_retention()
            .bucket(&fixture.bucket)
            .key(&saved.id)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not read the locked fixture object"));
        let settings = stored.retention().unwrap();
        assert_eq!(settings.mode(), Some(&ObjectLockRetentionMode::Governance));
        let until = settings.retain_until_date().unwrap().to_millis().unwrap();
        assert!((before - 1_000 + DAY_MILLIS..=after + DAY_MILLIS).contains(&until));
        let head = store.head_file(&saved.id).await.unwrap().unwrap();
        assert_eq!(head.bytes, bytes.len() as u64);
        if bytes.len() == limit {
            assert!(
                head.etag
                    .as_deref()
                    .is_some_and(|etag| etag.trim_matches('"').ends_with("-2"))
            );
        }
    }
}

async fn protected_bucket_contract(fixture: &Fixture) {
    let store = Uploads::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        NonZeroUsize::MIN,
    )
    .unwrap();
    let initial = store.describe_bucket_protection().await.unwrap();
    assert_eq!(initial.versioning, BucketVersioning::Enabled);
    assert!(initial.object_lock.enabled);
    assert_eq!(initial.object_lock.mode, None);
    assert_eq!(
        initial.meets(RetentionMode::Governance, 7).reasons,
        ["the bucket has no default retention rule"]
    );

    store
        .client()
        .put_object_lock_configuration()
        .bucket(store.bucket())
        .object_lock_configuration(
            ObjectLockConfiguration::builder()
                .object_lock_enabled(ObjectLockEnabled::Enabled)
                .rule(
                    ObjectLockRule::builder()
                        .default_retention(
                            DefaultRetention::builder()
                                .mode(ObjectLockRetentionMode::Governance)
                                .days(7)
                                .build(),
                        )
                        .build(),
                )
                .build(),
        )
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not configure disposable fixture retention"));

    let protection = store.describe_bucket_protection().await.unwrap();
    assert_eq!(protection.object_lock.mode, Some(RetentionMode::Governance));
    assert_eq!(protection.object_lock.days, Some(7));
    assert!(protection.meets(RetentionMode::Governance, 7).ok);
    let stricter = protection.meets(RetentionMode::Compliance, 8);
    assert!(!stricter.ok);
    assert_eq!(
        stricter.reasons,
        [
            "default retention mode is GOVERNANCE, COMPLIANCE is required",
            "default retention is 7 days, at least 8 are required",
        ]
    );
}

fn site_files() -> [File; 2] {
    [
        File {
            path: SitePath::new("/index.html").unwrap(),
            body: Bytes::from_static(b"<title>Rust</title>"),
            content_type: None,
        },
        File {
            path: SitePath::new("/assets/rust-test.css").unwrap(),
            body: Bytes::from_static(b"body{}"),
            content_type: None,
        },
    ]
}

fn request<'a>(site: &'a Id, release: &'a Id, files: &'a [File]) -> Request<'a> {
    Request {
        site_id: site,
        release_id: release,
        files,
        routing: Routing {
            base_path: Some(SitePath::new("/docs").unwrap()),
            unmatched_paths: UnmatchedPaths::ServeIndex,
        },
        cancel: CancellationToken::new(),
    }
}

#[tokio::test]
#[ignore = "requires an isolated loopback MinIO instance"]
async fn minio_live_static_release_contract() {
    let fixture = Fixture::create().await;
    let target = StaticSite::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        fixture.public_url.clone(),
    )
    .unwrap();
    let site = Id::new("rust-site").unwrap();
    let release_one = Id::new("rust-one").unwrap();
    let release_two = Id::new("rust-two").unwrap();
    let files = site_files();
    let cancelled = request(&site, &release_one, &files);
    cancelled.cancel.cancel();
    assert_eq!(
        target.deploy(cancelled).await.unwrap_err(),
        DeployError::Cancelled
    );
    let first = target
        .deploy(request(&site, &release_one, &files))
        .await
        .unwrap();
    assert_eq!(first.file_count, 2);
    assert_eq!(
        target
            .deploy(request(&site, &release_one, &files))
            .await
            .unwrap_err(),
        DeployError::Conflict
    );
    let Origin::StaticFiles {
        manifest_url,
        files_base_url,
    } = first.origin
    else {
        panic!("expected static release");
    };
    assert!(files_base_url.ends_with("/files/"));
    assert!(manifest_url.ends_with("/rust-one/manifest.json"));
    let root = format!("{}{}/", fixture.prefix, site.as_str());
    let manifest_key = format!("{root}{}/manifest.json", release_one.as_str());
    let manifest = fixture
        .client
        .get_object()
        .bucket(&fixture.bucket)
        .key(manifest_key)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not read fixture manifest"));
    assert_eq!(
        manifest.content_type(),
        Some("application/json; charset=utf-8")
    );
    let bytes = manifest
        .body
        .collect()
        .await
        .unwrap_or_else(|_| panic!("could not load fixture manifest"));
    let manifest: Manifest = serde_json::from_slice(&bytes.into_bytes()).unwrap();
    assert_eq!(manifest.release_id, release_one);
    assert_eq!(manifest.routing, first.routing);
    assert_eq!(
        manifest.files[&files[1].path].content_type,
        "text/css; charset=utf-8"
    );
    assert_eq!(manifest.files[&files[0].path].etag.len(), 32);
    target
        .deploy(request(&site, &release_two, &files))
        .await
        .unwrap();
    target
        .remove(&site, std::slice::from_ref(&release_two))
        .await
        .unwrap();
    let remaining = fixture
        .client
        .list_objects_v2()
        .bucket(&fixture.bucket)
        .prefix(root)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not list fixture release"));
    assert_eq!(remaining.contents().len(), 3);
    assert!(
        remaining
            .contents()
            .iter()
            .all(|object| object.key().is_some_and(|key| key.contains("/rust-two/")))
    );
    target.remove(&site, &[]).await.unwrap();
    fixture.drop_bucket().await;
}

#[tokio::test]
#[ignore = "requires an isolated loopback MinIO instance"]
async fn minio_live_parallel_release_failure_keeps_the_existing_asset() {
    let fixture = Fixture::create().await;
    let site = Id::new("rust-site").unwrap();
    let release = Id::new("rust-conflicting-release").unwrap();
    let root = format!("{}{}/{}/", fixture.prefix, site.as_str(), release.as_str());
    let existing = format!("{root}files/index.html");
    let sentinel = b"rust-original-release-asset";
    fixture
        .client
        .put_object()
        .bucket(&fixture.bucket)
        .key(&existing)
        .body(Bytes::from_static(sentinel).into())
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not stage the isolated static asset"));

    let target = StaticSite::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        fixture.public_url.clone(),
    )
    .unwrap()
    .with_upload_concurrency(NonZeroUsize::new(2).unwrap());
    let result = AssertUnwindSafe(async {
        assert_eq!(
            target
                .deploy(request(&site, &release, &site_files()))
                .await
                .unwrap_err(),
            DeployError::Conflict
        );
        let listing = fixture
            .client
            .list_objects_v2()
            .bucket(&fixture.bucket)
            .prefix(&root)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not list the isolated release"));
        assert_eq!(listing.contents().len(), 1);
        assert_eq!(listing.contents()[0].key(), Some(existing.as_str()));
        let original = fixture
            .client
            .get_object()
            .bucket(&fixture.bucket)
            .key(&existing)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not inspect the original asset"));
        assert_eq!(
            original.body.collect().await.unwrap().into_bytes().as_ref(),
            sentinel
        );
    })
    .catch_unwind()
    .await;
    target.remove(&site, &[]).await.unwrap();
    fixture.drop_bucket().await;
    if let Err(failure) = result {
        resume_unwind(failure);
    }
}

#[test]
fn static_deployment_exposes_portable_content_type_and_default_prefix() {
    assert_eq!(DEFAULT_SITE_PREFIX, "sites/");
    assert_eq!(
        content_type_for("/assets/main.JS", None),
        "text/javascript; charset=utf-8"
    );
    assert_eq!(
        content_type_for("/assets/.js", None),
        "application/octet-stream"
    );
    assert_eq!(
        content_type_for("/assets/main.JS", Some("\u{feff} text/plain \u{feff}")),
        "text/plain"
    );
}

#[tokio::test]
#[ignore = "requires an isolated loopback MinIO instance"]
async fn minio_live_cancelling_after_the_publish_phase_removes_the_release_attempt() {
    let fixture = Fixture::create().await;
    let target = StaticSite::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        fixture.prefix.clone(),
        fixture.public_url.clone(),
    )
    .unwrap();
    let site = Id::new("rust-site").unwrap();
    let release = Id::new("rust-cancelled-release").unwrap();
    let root = format!("{}{}/{}/", fixture.prefix, site.as_str(), release.as_str());
    let files = site_files();
    let request = request(&site, &release, &files);
    let cancel = request.cancel.clone();
    let (report, mut progress) = tokio::sync::mpsc::channel(8);
    let result = AssertUnwindSafe(async {
        let (publication, noticed) = tokio::join!(
            target.deploy_with_context(
                request,
                DeployContext {
                    progress: Some(&report),
                    ..DeployContext::default()
                }
            ),
            async {
                let phase = tokio::time::timeout(Duration::from_secs(5), progress.recv())
                    .await
                    .unwrap();
                cancel.cancel();
                phase
            }
        );
        assert_eq!(noticed, Some(Progress::Phase(Phase::Publishing)));
        assert_eq!(publication.unwrap_err(), DeployError::Cancelled);
        let remaining = fixture
            .client
            .list_objects_v2()
            .bucket(&fixture.bucket)
            .prefix(&root)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not list the cancelled release"));
        assert!(remaining.contents().is_empty());
    })
    .catch_unwind()
    .await;
    target.remove(&site, &[]).await.unwrap();
    fixture.drop_bucket().await;
    if let Err(failure) = result {
        resume_unwind(failure);
    }
}

#[tokio::test]
#[ignore = "requires loopback MinIO and the pinned published S3 target"]
async fn minio_live_static_deployment_origin_matches_published_bond() {
    let fixture = Fixture::create().await;
    let public = fixture.public_url.join("rust-public///").unwrap();
    let scoped = format!("{}rust space:@%!(test)/répertoire", fixture.prefix);
    let prefix = format!("///{scoped}///");
    let site = Id::new("rust-site").unwrap();
    let release = Id::new("rust-addresses").unwrap();
    let name = Id::new("rust-static-fixture").unwrap();
    let routing =
        json!({"basePath":"\u{feff} /rust-docs/// \u{feff}","unmatchedPaths":"serve-index"});
    let extensions = [
        "HTML",
        "htm",
        "js",
        "mjs",
        "cjs",
        "css",
        "json",
        "webmanifest",
        "map",
        "xml",
        "rss",
        "atom",
        "txt",
        "md",
        "csv",
        "svg",
        "png",
        "jpg",
        "jpeg",
        "gif",
        "webp",
        "avif",
        "ico",
        "bmp",
        "woff",
        "woff2",
        "ttf",
        "otf",
        "eot",
        "wasm",
        "mp3",
        "wav",
        "ogg",
        "mp4",
        "webm",
        "pdf",
        "zip",
        "unknown",
    ];
    let mut inputs = extensions
        .into_iter()
        .map(|ext| (format!("/assets/rust.{ext}"), None))
        .collect::<Vec<_>>();
    inputs.extend([
        ("/index.html".into(), Some("text/html; charset=utf-8")),
        (
            "/custom.xml".into(),
            Some("\u{feff} application/custom+json \u{feff}"),
        ),
        ("/blank.css".into(), Some(" \t ")),
        ("/assets/.json".into(), None),
        ("/assets/nosuffix".into(), None),
    ]);
    let files = inputs
        .iter()
        .map(|(path, content_type)| File {
            path: SitePath::new(path).unwrap(),
            body: Bytes::from_static(b"rust-public-file"),
            content_type: content_type.map(str::to_owned),
        })
        .collect::<Vec<_>>();
    let expectations = json!({
        "name": name,
        "routing": routing,
        "prefix": prefix,
        "publicBaseUrl": public.as_str(),
        "files": inputs.iter().map(|(path, content_type)| {
            if let Some(content_type) = content_type {
                json!({"path": path, "contentType": content_type})
            } else {
                json!({"path": path})
            }
        }).collect::<Vec<_>>()
    });
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/deploy-s3-reference.mjs");
    let published = std::env::var_os("MOLECULE_TEST_S3_DEPLOY_JS_MODULE").unwrap();
    let node = std::env::var_os("MOLECULE_TEST_S3_DEPLOY_NODE").unwrap();
    let mut process = Command::new(node)
        .env_clear()
        .arg(source)
        .arg(published)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    process
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&expectations).unwrap())
        .unwrap();
    let expected = process.wait_with_output().unwrap();
    assert!(
        expected.status.success(),
        "published S3 deploy target fixture failed"
    );
    let expected: Value = serde_json::from_slice(&expected.stdout).unwrap();

    let target = StaticSite::new(
        fixture.client.clone(),
        fixture.bucket.clone(),
        prefix,
        public,
    )
    .unwrap()
    .with_name(name);
    let result = AssertUnwindSafe(async {
        let mut deploy = request(&site, &release, &files);
        deploy.routing = serde_json::from_value(routing).unwrap();
        let deployed = target.deploy(deploy).await.unwrap();
        let manifest_key = format!(
            "{scoped}/{}/{}/manifest.json",
            site.as_str(),
            release.as_str()
        );
        let object = fixture
            .client
            .get_object()
            .bucket(&fixture.bucket)
            .key(manifest_key)
            .send()
            .await
            .unwrap_or_else(|_| panic!("could not read the published manifest from MinIO"));
        let content = object.body.collect().await.unwrap().into_bytes();
        let mut manifest: Value = serde_json::from_slice(&content).unwrap();
        let published = manifest
            .as_object_mut()
            .unwrap()
            .remove("publishedAt")
            .unwrap();
        assert!(chrono::DateTime::parse_from_rfc3339(published.as_str().unwrap()).is_ok());
        assert_eq!(json!({"release": deployed, "manifest": manifest}), expected);
    })
    .catch_unwind()
    .await;
    target.remove(&site, &[]).await.unwrap();
    fixture.drop_bucket().await;
    if let Err(failure) = result {
        resume_unwind(failure);
    }
}

#[tokio::test]
#[ignore = "requires the configured S3 uploads sandbox and writes one rust-* object"]
async fn s3_vendor_live_uploads_reads_and_removes_one_scoped_object() {
    for binding in [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_S3_BUCKET",
    ] {
        assert!(
            std::env::var(binding).is_ok_and(|value| !value.is_empty()),
            "configured uploads sandbox is missing a required binding"
        );
    }
    for binding in ["AWS_S3_ENDPOINT", "AWS_ENDPOINT_URL_S3"] {
        if let Ok(endpoint) = std::env::var(binding) {
            let endpoint = Url::parse(&endpoint).unwrap_or_else(|_| panic!("invalid S3 endpoint"));
            assert_eq!(endpoint.scheme(), "https");
            assert!(
                !matches!(
                    endpoint.host_str(),
                    Some("127.0.0.1" | "localhost" | "[::1]")
                ),
                "use the MinIO contracts for a loopback endpoint"
            );
        }
    }
    let prefix = format!("rust-uploads-{}/", Uuid::new_v4().simple());
    let store = Uploads::from_environment(prefix.clone(), NonZeroUsize::new(64 * 1024).unwrap())
        .expect("configured uploads sandbox is unavailable");
    let body = b"rust-cloud-uploads-conformance";
    let saved = store.upload(upload(body, "text/plain")).await.unwrap();
    assert!(
        saved.id.starts_with(&prefix),
        "unexpected S3 upload namespace"
    );
    let verification = AssertUnwindSafe(async {
        assert_eq!(saved.size, body.len() as u64);
        let location = Url::parse(saved.location.as_deref().expect("upload object address"))
            .unwrap_or_else(|_| panic!("invalid upload object address"));
        assert_eq!(location.scheme(), "https");
        assert!(location.path().ends_with(&saved.id));
        assert!(location.username().is_empty() && location.password().is_none());
        assert!(location.query().is_none() && location.fragment().is_none());
        let head = store.head_file(&saved.id).await.unwrap().unwrap();
        assert_eq!(head.bytes, saved.size);
        let mut stream = store.get_file(&saved.id).await.unwrap().unwrap();
        let mut read = Vec::new();
        stream.read_to_end(&mut read).await.unwrap();
        assert_eq!(read, body);
    })
    .catch_unwind()
    .await;
    store.delete_file(&saved.id).await.unwrap();
    assert!(store.get_file(&saved.id).await.unwrap().is_none());
    assert!(store.head_file(&saved.id).await.unwrap().is_none());
    if let Err(failure) = verification {
        resume_unwind(failure);
    }
}

#[tokio::test]
#[ignore = "requires the configured S3-compatible deployment sandbox"]
async fn s3_vendor_live_scoped_static_release() {
    if let Ok(endpoint) = std::env::var("DEPLOY_TARGET_S3_ENDPOINT") {
        let endpoint = Url::parse(&endpoint).unwrap_or_else(|_| panic!("invalid S3 endpoint"));
        assert!(
            !matches!(
                endpoint.host_str(),
                Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
            ),
            "use the MinIO contracts for a loopback endpoint"
        );
    }
    let prefix = format!("rust-{}/", Uuid::new_v4().simple());
    let target = StaticSite::from_environment(prefix).unwrap();
    scoped_static_release(target).await;
}

#[tokio::test]
#[ignore = "requires the configured AWS S3 uploads sandbox for a rust-prefixed static release"]
async fn s3_aws_sandbox_publishes_and_removes_a_scoped_static_release() {
    let binding = |name| {
        std::env::var(name)
            .ok()
            .filter(|value| !value.is_empty())
            .expect("AWS S3 sandbox is missing a required binding")
    };
    let bucket = binding("AWS_S3_BUCKET");
    let endpoint = std::env::var("AWS_S3_ENDPOINT")
        .or_else(|_| std::env::var("AWS_ENDPOINT_URL_S3"))
        .ok()
        .map(|address| Url::parse(&address).expect("invalid AWS S3 sandbox endpoint"));
    assert!(endpoint.as_ref().is_none_or(|url| url.scheme() == "https"));
    let client = Connection {
        endpoint,
        region: std::env::var("AWS_S3_REGION")
            .or_else(|_| std::env::var("AWS_REGION"))
            .unwrap_or_else(|_| "us-east-1".to_owned()),
        credentials: Credentials::new(
            binding("AWS_ACCESS_KEY_ID"),
            binding("AWS_SECRET_ACCESS_KEY"),
            std::env::var("AWS_SESSION_TOKEN").ok(),
            None,
            "rust-static-release",
        ),
        force_path_style: std::env::var("AWS_S3_FORCE_PATH_STYLE").as_deref() == Ok("true"),
    }
    .open()
    .expect("AWS S3 sandbox is unavailable");
    let prefix = format!("rust-static-{}/", Uuid::new_v4().simple());
    let list = || {
        client
            .list_objects_v2()
            .bucket(&bucket)
            .prefix(&prefix)
            .max_keys(1)
    };
    let before = list()
        .send()
        .await
        .unwrap_or_else(|_| panic!("AWS S3 sandbox cannot list the isolated prefix"));
    assert!(
        before.contents().is_empty(),
        "isolated AWS S3 prefix must be fresh"
    );
    let check_key = ObjectIdentifier::builder()
        .key(format!("{prefix}rust-delete-permission"))
        .build()
        .unwrap();
    let delete = Delete::builder().objects(check_key).build().unwrap();
    let deletion = client
        .delete_objects()
        .bucket(&bucket)
        .delete(delete)
        .send()
        .await
        .unwrap_or_else(|_| {
            panic!("AWS S3 sandbox cannot delete objects from the isolated prefix")
        });
    assert!(
        deletion.errors().is_empty(),
        "AWS S3 sandbox refused scoped cleanup"
    );
    let target = StaticSite::new(
        client.clone(),
        bucket.clone(),
        prefix.clone(),
        Url::parse("https://rust-static.example.test/").unwrap(),
    )
    .expect("could not construct isolated AWS S3 deployment target");
    scoped_static_release(target).await;
    let remaining = list()
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not confirm isolated AWS S3 cleanup"));
    assert!(remaining.contents().is_empty());
}

#[tokio::test]
#[ignore = "requires a fresh isolated loopback MinIO started with deployment credentials"]
async fn s3_configured_loopback_uses_deployment_credentials() {
    assert_eq!(
        std::env::var("MOLECULE_TEST_CONFIGURED_MINIO").as_deref(),
        Ok("1")
    );
    let endpoint =
        std::env::var("DEPLOY_TARGET_S3_ENDPOINT").expect("set configured fixture endpoint");
    let endpoint =
        Url::parse(&endpoint).unwrap_or_else(|_| panic!("invalid configured fixture endpoint"));
    assert!(matches!(
        endpoint.host_str(),
        Some("127.0.0.1" | "localhost")
    ));
    let bucket = std::env::var("DEPLOY_TARGET_S3_BUCKET").expect("set configured fixture bucket");
    let access =
        std::env::var("DEPLOY_TARGET_S3_ACCESS_KEY_ID").expect("set configured fixture access key");
    let secret = std::env::var("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY")
        .expect("set configured fixture secret key");
    let client = Connection {
        endpoint: Some(endpoint),
        region: std::env::var("DEPLOY_TARGET_S3_REGION").unwrap_or_else(|_| "auto".to_owned()),
        credentials: Credentials::new(access, secret, None, None, "rust-configured-minio"),
        force_path_style: std::env::var("DEPLOY_TARGET_S3_FORCE_PATH_STYLE").as_deref()
            == Ok("true"),
    }
    .open()
    .unwrap_or_else(|_| panic!("could not connect to configured MinIO"));
    assert!(
        client.head_bucket().bucket(&bucket).send().await.is_err(),
        "use a fresh isolated MinIO bucket"
    );
    client
        .create_bucket()
        .bucket(&bucket)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not create configured fixture bucket"));
    let prefix = format!("rust-{}/", Uuid::new_v4().simple());
    let target = StaticSite::from_environment(prefix)
        .unwrap_or_else(|_| panic!("failed to resolve the configured deployment target"));
    let result = AssertUnwindSafe(scoped_static_release(target))
        .catch_unwind()
        .await;
    client
        .delete_bucket()
        .bucket(bucket)
        .send()
        .await
        .unwrap_or_else(|_| panic!("configured fixture bucket was not empty after cleanup"));
    if let Err(failure) = result {
        resume_unwind(failure);
    }
}

async fn scoped_static_release(target: StaticSite) {
    let site = Id::new("rust-site").unwrap();
    let release = Id::new("rust-release").unwrap();
    let files = site_files();
    let result = AssertUnwindSafe(async {
        let (progress, mut events) = tokio::sync::mpsc::channel(2);
        let receipt = target
            .deploy_with_context(
                request(&site, &release, &files),
                DeployContext {
                    progress: Some(&progress),
                    ..DeployContext::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(receipt.file_count, 2);
        assert_eq!(
            events.try_recv().unwrap(),
            Progress::Phase(Phase::Publishing)
        );
        assert!(matches!(
            events.try_recv().unwrap(),
            Progress::Log(line) if line.starts_with("Uploading 2 files")
        ));
        assert_eq!(
            target
                .deploy(request(&site, &release, &files))
                .await
                .unwrap_err(),
            DeployError::Conflict
        );
    })
    .catch_unwind()
    .await;
    target.remove(&site, &[]).await.unwrap();
    if let Err(failure) = result {
        resume_unwind(failure);
    }
}

#[test]
fn s3_bucket_protection_meets_and_secrets_contract() {
    let definitions = Definitions::default();
    Uploads::register_secrets(&definitions);
    for required in [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_S3_BUCKET",
    ] {
        let def = definitions.get(required).expect("required secret");
        assert!(def.required);
    }
    for optional in [
        "AWS_S3_REGION",
        "AWS_S3_ENDPOINT",
        "AWS_S3_FORCE_PATH_STYLE",
    ] {
        let def = definitions.get(optional).expect("optional secret");
        assert!(!def.required);
    }

    let base = BucketProtection {
        versioning: BucketVersioning::Enabled,
        object_lock: ObjectLock {
            enabled: true,
            mode: Some(RetentionMode::Compliance),
            days: Some(30),
            years: None,
        },
        checked_at: "2026-10-05T00:00:00.000Z".to_owned(),
    };
    assert!(base.meets(RetentionMode::Compliance, 30).ok);
    assert!(base.meets(RetentionMode::Governance, 30).ok);

    let gov = BucketProtection {
        object_lock: ObjectLock {
            mode: Some(RetentionMode::Governance),
            ..base.object_lock.clone()
        },
        ..base.clone()
    };
    assert!(gov.meets(RetentionMode::Governance, 30).ok);
    let stricter = gov.meets(RetentionMode::Compliance, 30);
    assert!(!stricter.ok);
    assert_eq!(
        stricter.reasons,
        ["default retention mode is GOVERNANCE, COMPLIANCE is required"]
    );

    let years = BucketProtection {
        object_lock: ObjectLock {
            enabled: true,
            mode: Some(RetentionMode::Compliance),
            days: None,
            years: Some(1),
        },
        ..base.clone()
    };
    assert!(years.meets(RetentionMode::Compliance, 365).ok);
    assert!(!years.meets(RetentionMode::Compliance, 366).ok);

    let bare = BucketProtection {
        versioning: BucketVersioning::Off,
        object_lock: ObjectLock::default(),
        checked_at: base.checked_at.clone(),
    };
    assert_eq!(bare.meets(RetentionMode::Compliance, 30).reasons.len(), 2);

    let suspended = BucketProtection {
        versioning: BucketVersioning::Suspended,
        ..base
    };
    assert_eq!(
        suspended.meets(RetentionMode::Governance, 1).reasons,
        ["versioning is Suspended, not Enabled"]
    );
}

#[tokio::test]
async fn s3_uploads_stub_server_covers_put_multipart_abort_head_get_delete_and_protection() {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct State {
        objects: HashMap<String, (Vec<u8>, HashMap<String, String>)>,
        events: Vec<String>,
        open_uploads: HashMap<String, Vec<(u32, Vec<u8>)>>,
        versioning: String,
        lock_mode: Option<String>,
        lock_days: Option<u32>,
        lock_404: bool,
        bucket_exists: bool,
    }

    let state = Arc::new(Mutex::new(State {
        versioning: "Enabled".to_owned(),
        lock_mode: Some("COMPLIANCE".to_owned()),
        lock_days: Some(30),
        bucket_exists: true,
        ..State::default()
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_state = Arc::clone(&state);
    let server = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&server_state);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or_default().to_owned();
                let target = parts.next().unwrap_or_default().to_owned();
                let mut headers = HashMap::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        break;
                    }
                    let trimmed = line.trim_end_matches(['\r', '\n']);
                    if trimmed.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = trimmed.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                    }
                }
                if headers
                    .get("expect")
                    .is_some_and(|v| v.eq_ignore_ascii_case("100-continue"))
                {
                    let _ = reader
                        .get_mut()
                        .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
                        .await;
                }
                let mut body = Vec::new();
                if headers
                    .get("transfer-encoding")
                    .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
                {
                    loop {
                        let mut size_line = String::new();
                        if reader.read_line(&mut size_line).await.unwrap_or(0) == 0 {
                            break;
                        }
                        let hex = size_line.split(';').next().unwrap_or_default().trim();
                        let size = usize::from_str_radix(hex, 16).unwrap_or(0);
                        if size == 0 {
                            let mut trailer = String::new();
                            while reader.read_line(&mut trailer).await.unwrap_or(0) > 0 {
                                if trailer == "\r\n" || trailer == "\n" {
                                    break;
                                }
                                trailer.clear();
                            }
                            break;
                        }
                        let mut chunk = vec![0u8; size];
                        let _ = reader.read_exact(&mut chunk).await;
                        body.extend_from_slice(&chunk);
                        let mut crlf = [0u8; 2];
                        let _ = reader.read_exact(&mut crlf).await;
                    }
                } else if let Some(len) = headers
                    .get("content-length")
                    .and_then(|v| v.parse::<usize>().ok())
                {
                    body.resize(len, 0);
                    let _ = reader.read_exact(&mut body).await;
                }

                let parsed = Url::parse(&format!("http://s3.local{target}")).unwrap();
                let path = parsed.path().trim_start_matches('/');
                let (bucket, key) = path.split_once('/').unwrap_or((path, ""));
                let query: HashMap<String, String> = parsed.query_pairs().into_owned().collect();

                let (status, resp_headers, resp_body): (u16, Vec<(String, String)>, Vec<u8>) = {
                    let mut s = st.lock().unwrap();
                    if !s.bucket_exists {
                        if method == "HEAD" {
                            (404, vec![], vec![])
                        } else {
                            (
                                404,
                                vec![("content-type".into(), "application/xml".into())],
                                b"<?xml version=\"1.0\"?><Error><Code>NoSuchBucket</Code></Error>"
                                    .to_vec(),
                            )
                        }
                    } else if method == "HEAD" && key.is_empty() {
                        s.events.push("head-bucket".into());
                        (200, vec![], vec![])
                    } else if method == "GET" && query.contains_key("versioning") {
                        s.events.push("versioning".into());
                        let xml = if s.versioning == "off" {
                            "<?xml version=\"1.0\"?><VersioningConfiguration/>".to_owned()
                        } else {
                            format!(
                                "<?xml version=\"1.0\"?><VersioningConfiguration><Status>{}</Status></VersioningConfiguration>",
                                s.versioning
                            )
                        };
                        (
                            200,
                            vec![("content-type".into(), "application/xml".into())],
                            xml.into_bytes(),
                        )
                    } else if method == "GET" && query.contains_key("object-lock") {
                        s.events.push("object-lock".into());
                        if s.lock_404 {
                            (
                                404,
                                vec![("content-type".into(), "application/xml".into())],
                                b"<?xml version=\"1.0\"?><Error><Code>ObjectLockConfigurationNotFoundError</Code></Error>"
                                    .to_vec(),
                            )
                        } else {
                            let rule = match (&s.lock_mode, s.lock_days) {
                                (Some(mode), Some(days)) => format!(
                                    "<Rule><DefaultRetention><Mode>{mode}</Mode><Days>{days}</Days></DefaultRetention></Rule>"
                                ),
                                _ => String::new(),
                            };
                            let xml = format!(
                                "<?xml version=\"1.0\"?><ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled>{rule}</ObjectLockConfiguration>"
                            );
                            (
                                200,
                                vec![("content-type".into(), "application/xml".into())],
                                xml.into_bytes(),
                            )
                        }
                    } else if method == "POST" && query.contains_key("uploads") {
                        s.events.push(format!("mpu-create:{key}"));
                        s.open_uploads.insert("mpu-1".into(), Vec::new());
                        let xml = format!(
                            "<?xml version=\"1.0\"?><InitiateMultipartUploadResult><Bucket>{bucket}</Bucket><Key>{key}</Key><UploadId>mpu-1</UploadId></InitiateMultipartUploadResult>"
                        );
                        (
                            200,
                            vec![("content-type".into(), "application/xml".into())],
                            xml.into_bytes(),
                        )
                    } else if method == "PUT" && query.contains_key("partNumber") {
                        let num: u32 = query["partNumber"].parse().unwrap();
                        s.events.push(format!("mpu-part:{num}"));
                        if let Some(parts) = s.open_uploads.get_mut("mpu-1") {
                            parts.push((num, body));
                        }
                        let mut h = vec![("etag".into(), format!("\"part-{num}\""))];
                        if let Some(sha) = headers.get("x-amz-checksum-sha256") {
                            h.push(("x-amz-checksum-sha256".into(), sha.clone()));
                        }
                        if let Some(crc) = headers.get("x-amz-checksum-crc32") {
                            h.push(("x-amz-checksum-crc32".into(), crc.clone()));
                        }
                        (200, h, vec![])
                    } else if method == "POST" && query.contains_key("uploadId") {
                        s.events.push(format!("mpu-complete:{key}"));
                        let mut parts = s.open_uploads.remove("mpu-1").unwrap_or_default();
                        parts.sort_by_key(|(n, _)| *n);
                        let full: Vec<u8> = parts.into_iter().flat_map(|(_, b)| b).collect();
                        s.objects.insert(key.to_owned(), (full, headers.clone()));
                        let xml = format!(
                            "<?xml version=\"1.0\"?><CompleteMultipartUploadResult><Location>http://{addr}/{bucket}/{key}</Location><Bucket>{bucket}</Bucket><Key>{key}</Key><ETag>\"mpu-2\"</ETag></CompleteMultipartUploadResult>"
                        );
                        (
                            200,
                            vec![("content-type".into(), "application/xml".into())],
                            xml.into_bytes(),
                        )
                    } else if method == "DELETE" && query.contains_key("uploadId") {
                        s.events.push("mpu-abort".into());
                        s.open_uploads.remove("mpu-1");
                        (204, vec![], vec![])
                    } else if method == "PUT" {
                        s.events.push(format!("put:{key}"));
                        s.objects.insert(key.to_owned(), (body, headers.clone()));
                        (200, vec![("etag".into(), "\"etag-single\"".into())], vec![])
                    } else if method == "HEAD" {
                        s.events.push(format!("head:{key}"));
                        if let Some((data, _)) = s.objects.get(key) {
                            (
                                200,
                                vec![
                                    ("content-length".into(), data.len().to_string()),
                                    ("etag".into(), "\"etag-single\"".into()),
                                    (
                                        "last-modified".into(),
                                        "Wed, 01 May 2024 08:00:00 GMT".into(),
                                    ),
                                ],
                                vec![],
                            )
                        } else {
                            (404, vec![], vec![])
                        }
                    } else if method == "GET" {
                        s.events.push(format!("get:{key}"));
                        if let Some((data, _)) = s.objects.get(key) {
                            (200, vec![], data.clone())
                        } else {
                            (
                                404,
                                vec![("content-type".into(), "application/xml".into())],
                                b"<?xml version=\"1.0\"?><Error><Code>NoSuchKey</Code></Error>"
                                    .to_vec(),
                            )
                        }
                    } else if method == "DELETE" {
                        s.events.push(format!("delete:{key}"));
                        s.objects.remove(key);
                        (204, vec![], vec![])
                    } else {
                        (400, vec![], vec![])
                    }
                };

                let has_cl = resp_headers
                    .iter()
                    .any(|(k, _)| k.eq_ignore_ascii_case("content-length"));
                let mut head = format!("HTTP/1.1 {status} OK\r\nconnection: close\r\n");
                if !has_cl {
                    head.push_str(&format!("content-length: {}\r\n", resp_body.len()));
                }
                for (k, v) in resp_headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let stream = reader.get_mut();
                let _ = stream.write_all(head.as_bytes()).await;
                if method != "HEAD" {
                    let _ = stream.write_all(&resp_body).await;
                }
                let _ = stream.flush().await;
            });
        }
    });

    let client = Connection {
        endpoint: Some(Url::parse(&format!("http://{addr}")).unwrap()),
        region: "us-east-1".to_owned(),
        credentials: Credentials::new("ak", "sk", None, None, "rust-stub"),
        force_path_style: true,
    }
    .open()
    .unwrap();

    // ChecksumPolicy::None cannot be combined with ObjectRetention (in either order).
    let base = Uploads::new(
        client.clone(),
        "rust-uploads".to_owned(),
        String::new(),
        NonZeroUsize::new(6 * 1024 * 1024).unwrap(),
    )
    .unwrap();
    assert_eq!(
        base.with_checksum(ChecksumPolicy::None)
            .unwrap()
            .with_retention(ObjectRetention {
                mode: RetentionMode::Compliance,
                days: NonZeroU32::new(7).unwrap(),
            })
            .err(),
        Some(S3Error::InvalidConfiguration)
    );
    let base2 = Uploads::new(
        client.clone(),
        "rust-uploads".to_owned(),
        String::new(),
        NonZeroUsize::new(6 * 1024 * 1024).unwrap(),
    )
    .unwrap();
    assert_eq!(
        base2
            .with_retention(ObjectRetention {
                mode: RetentionMode::Compliance,
                days: NonZeroU32::new(7).unwrap(),
            })
            .unwrap()
            .with_checksum(ChecksumPolicy::None)
            .err(),
        Some(S3Error::InvalidConfiguration)
    );

    // Empty prefix store with SHA256 checksum + COMPLIANCE retention + STANDARD_IA storage class.
    let store = Uploads::with_options(
        client.clone(),
        "rust-uploads".to_owned(),
        String::new(),
        UploadOptions {
            max_bytes: NonZeroUsize::new(6 * 1024 * 1024).unwrap(),
            part_size_bytes: None,
            storage_class: Some(StorageClass::StandardIa),
        },
    )
    .unwrap()
    .with_retention(ObjectRetention {
        mode: RetentionMode::Compliance,
        days: NonZeroU32::new(30).unwrap(),
    })
    .unwrap()
    .with_checksum(ChecksumPolicy::Sha256)
    .unwrap();

    // Single PutObject with long filename/encoding/mimetype truncation & headers verified.
    let mut single_req = upload(b"hello-s3", "text/plain");
    single_req.filename = Some("a".repeat(2000));
    single_req.encoding = "b".repeat(2000);
    let saved = store.upload(single_req).await.unwrap();
    assert!(Uuid::parse_str(&saved.id).is_ok());
    assert_eq!(saved.filename.len(), 1023);
    assert_eq!(saved.encoding.len(), 1023);
    assert_eq!(saved.size, 8);
    assert!(saved.uploaded);
    assert_eq!(
        saved.location.as_deref(),
        Some(format!("http://{addr}/rust-uploads/{}", saved.id).as_str())
    );
    {
        let s = state.lock().unwrap();
        let (bytes, hdrs) = &s.objects[&saved.id];
        assert_eq!(bytes, b"hello-s3");
        assert_eq!(
            hdrs.get("content-disposition").map(String::as_str),
            Some("attachment")
        );
        assert_eq!(
            hdrs.get("x-amz-storage-class").map(String::as_str),
            Some("STANDARD_IA")
        );
        assert_eq!(
            hdrs.get("x-amz-object-lock-mode").map(String::as_str),
            Some("COMPLIANCE")
        );
        assert!(hdrs.contains_key("x-amz-object-lock-retain-until-date"));
        assert!(hdrs.contains_key("x-amz-checksum-sha256"));
    }

    // head_file, get_file, invalid id ignored without network, delete_file.
    let head = store.head_file(&saved.id).await.unwrap().unwrap();
    assert_eq!(head.bytes, 8);
    assert_eq!(head.etag.as_deref(), Some("\"etag-single\""));
    assert!(head.last_modified.is_some());
    let mut stream = store.get_file(&saved.id).await.unwrap().unwrap();
    let mut downloaded = Vec::new();
    stream.read_to_end(&mut downloaded).await.unwrap();
    assert_eq!(downloaded, b"hello-s3");

    let events_before = state.lock().unwrap().events.len();
    assert!(store.head_file("not-a-uuid").await.unwrap().is_none());
    assert!(store.get_file("../escape").await.unwrap().is_none());
    store.delete_file("not-a-uuid").await.unwrap();
    assert_eq!(state.lock().unwrap().events.len(), events_before);

    store.delete_file(&saved.id).await.unwrap();
    assert!(store.get_file(&saved.id).await.unwrap().is_none());
    assert!(store.head_file(&saved.id).await.unwrap().is_none());

    // Multipart upload (> 5 MiB) succeeds with SHA256 checksums, and oversized (>6 MiB) aborts cleanly.
    let multipart_bytes = vec![b'z'; 5 * 1024 * 1024 + 512];
    let mp = store
        .upload(upload(&multipart_bytes, "application/octet-stream"))
        .await
        .unwrap();
    assert_eq!(mp.size, multipart_bytes.len() as u64);
    assert_eq!(
        state.lock().unwrap().objects[&mp.id].0.len(),
        multipart_bytes.len()
    );

    let too_big = vec![b'x'; 6 * 1024 * 1024 + 16];
    assert_eq!(
        store
            .upload(upload(&too_big, "application/octet-stream"))
            .await
            .unwrap_err(),
        UploadError::TooLarge
    );
    assert!(
        state
            .lock()
            .unwrap()
            .events
            .iter()
            .any(|e| e == "mpu-abort")
    );
    assert!(state.lock().unwrap().open_uploads.is_empty());

    // describe_bucket_protection: Enabled+COMPLIANCE, then no-lock 404 -> enabled:false, then missing bucket -> Unavailable.
    let prot = store.describe_bucket_protection().await.unwrap();
    assert_eq!(prot.versioning, BucketVersioning::Enabled);
    assert_eq!(prot.object_lock.mode, Some(RetentionMode::Compliance));
    assert_eq!(prot.object_lock.days, Some(30));
    assert!(prot.meets(RetentionMode::Compliance, 30).ok);

    {
        let mut s = state.lock().unwrap();
        s.versioning = "off".to_owned();
        s.lock_404 = true;
    }
    let prot_off = store.describe_bucket_protection().await.unwrap();
    assert_eq!(prot_off.versioning, BucketVersioning::Off);
    assert!(!prot_off.object_lock.enabled);

    state.lock().unwrap().bucket_exists = false;
    assert_eq!(
        store.head_file(&mp.id).await.unwrap_err(),
        UploadError::Unavailable
    );
    assert_eq!(
        store.describe_bucket_protection().await.unwrap_err(),
        S3Error::Unavailable
    );

    server.abort();
}
