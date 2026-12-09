use std::{fs, path::PathBuf, process::Command, sync::Arc};

use molecule_api::{
    bond::Registry,
    http::HttpError,
    secrets::{SECRETS, SecretError, SecretValue, SecretsProvider, sync_to_command},
};
use molecule_api_secrets_env::{Env, Options};
use uuid::Uuid;

#[tokio::test]
async fn env_layers_keep_precedence_and_persist_private_updates_atomically() {
    let root = Temp::new();
    let base = root.0.join(".env");
    let final_layer = root.0.join(".env.rust-override");
    fs::write(
        &base,
        "# fixture\nRUST_PRECEDENCE=base\nRUST_SHARED=layer-one\nRUST_EMPTY=\n",
    )
    .unwrap();
    fs::write(&final_layer,"RUST_PRECEDENCE=top\nRUST_SHARED=layer-two\nRUST_QUOTED=\"first\\nsecond\\tquote\\\"\\\\last\"\nRUST_SINGLE='value \\n'\n").unwrap();
    let opts = |files| Options {
        layers: vec![base.clone(), final_layer.clone()],
        prefer_files: files,
    };
    let process = Arc::new(|key: &str| match key {
        "RUST_PRECEDENCE" => Some(SecretValue::new("environment")),
        "RUST_FALLBACK" => Some(SecretValue::new("fixture fallback")),
        _ => None,
    });
    let environment_first = Env::with_environment(opts(false), process.clone()).unwrap();
    let files_first = Env::with_environment(opts(true), process.clone()).unwrap();
    assert_eq!(environment_first.name(), "env");
    assert!(environment_first.is_available().await);
    assert_value(&environment_first, "RUST_PRECEDENCE", "environment").await;
    assert_value(&files_first, "RUST_PRECEDENCE", "top").await;
    assert_value(&files_first, "RUST_FALLBACK", "fixture fallback").await;
    assert_value(&environment_first, "RUST_EMPTY", "").await;
    assert_value(
        &environment_first,
        "RUST_QUOTED",
        "first\nsecond\tquote\"\\last",
    )
    .await;
    assert_value(&environment_first, "RUST_SINGLE", "value \\n").await;
    assert!(
        environment_first
            .get("RUST_ABSENT")
            .await
            .unwrap()
            .is_none()
    );

    let value = SecretValue::new(" leading # quote \" and a slash \\ newline\n");
    let auxiliary = SecretValue::new("separate write");
    let (left, right) = tokio::join!(
        environment_first.set("RUST_PRECEDENCE", &value),
        files_first.set("RUST_OTHER", &auxiliary),
    );
    left.unwrap();
    right.unwrap();
    let reopened = Env::with_environment(opts(true), process.clone()).unwrap();
    assert_value(&reopened, "RUST_PRECEDENCE", value.expose()).await;
    assert_value(&reopened, "RUST_OTHER", auxiliary.expose()).await;
    assert_value(&environment_first, "RUST_PRECEDENCE", value.expose()).await;
    assert!(
        fs::read_to_string(&base)
            .unwrap()
            .contains("RUST_PRECEDENCE=base")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&final_layer).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(
        environment_first.set("RUST_BAD\nKEY", &auxiliary).await,
        Err(SecretError::Http(HttpError::InvalidRequest))
    );
    assert_eq!(
        environment_first
            .set("RUST_BAD", &SecretValue::new("embedded\0nul"))
            .await,
        Err(SecretError::Http(HttpError::InvalidRequest))
    );
    environment_first.delete("RUST_PRECEDENCE").await.unwrap();
    assert_value(&environment_first, "RUST_PRECEDENCE", "base").await;
    assert_value(&reopened, "RUST_PRECEDENCE", "base").await;

    let registry = Registry::default();
    registry.bond(SECRETS, Arc::new(reopened));
    let mut command = Command::new("sh");
    command
        .env_clear()
        .arg("-c")
        .arg("test -n \"$RUST_OTHER\" && test -z \"$RUST_FALLBACK\"");
    sync_to_command(&registry, &mut command, &["RUST_OTHER".into()])
        .await
        .unwrap();
    assert!(command.status().unwrap().success());
}

#[cfg(unix)]
#[tokio::test]
async fn env_at_a_symbolic_link_replaces_the_target_without_replacing_the_link() {
    let root = Temp::new();
    let file = root.0.join(".rust-env");
    let link = root.0.join(".env");
    fs::write(&file, "RUST_LINKED=before\n").unwrap();
    std::os::unix::fs::symlink(&file, &link).unwrap();
    let provider = Env::new(Options {
        layers: vec![link.clone()],
        prefer_files: true,
    })
    .unwrap();
    assert_value(&provider, "RUST_LINKED", "before").await;
    provider
        .set("RUST_LINKED", &SecretValue::new("after"))
        .await
        .unwrap();
    assert!(fs::symlink_metadata(link).unwrap().is_symlink());
    assert_value(&provider, "RUST_LINKED", "after").await;
    assert!(
        fs::read_to_string(file)
            .unwrap()
            .contains("RUST_LINKED=after")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn env_keeps_read_only_targets_intact_and_accepts_a_later_writable_update() {
    use std::os::unix::fs::PermissionsExt;

    let root = Temp::new();
    let file = root.0.join(".env");
    fs::write(&file, "RUST_MODE=before\n").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o400)).unwrap();
    let env = Env::with_environment(
        Options {
            layers: vec![file.clone()],
            prefer_files: true,
        },
        Arc::new(|_| None),
    )
    .unwrap();
    let replacement = SecretValue::new("after");
    if let Err(error) = fs::OpenOptions::new().write(true).open(&file) {
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(
            env.set("RUST_MODE", &replacement).await,
            Err(HttpError::Unavailable.into())
        );
        assert_eq!(
            env.delete("RUST_MODE").await,
            Err(HttpError::Unavailable.into())
        );
        assert_value(&env, "RUST_MODE", "before").await;
    }
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    env.set("RUST_MODE", &replacement).await.unwrap();
    assert_value(&env, "RUST_MODE", "after").await;
}

#[tokio::test]
async fn env_without_file_layers_uses_only_the_application_environment() {
    let provider = Env::with_environment(
        Options {
            layers: Vec::new(),
            prefer_files: true,
        },
        Arc::new(|key| (key == "RUST_LOCAL").then(|| SecretValue::new("fixture environment"))),
    )
    .unwrap();
    assert!(provider.is_available().await);
    assert_value(&provider, "RUST_LOCAL", "fixture environment").await;
    let selected = provider
        .get_many(&["RUST_LOCAL".into(), "RUST_MISSING".into()])
        .await
        .unwrap();
    assert!(selected["RUST_LOCAL"].is_some());
    assert!(selected["RUST_MISSING"].is_none());
    assert_eq!(
        provider.delete("RUST_LOCAL").await,
        Err(HttpError::InvalidConfiguration.into())
    );
    assert_eq!(
        provider
            .set("RUST_LOCAL", &SecretValue::new("invalid write"))
            .await,
        Err(HttpError::InvalidConfiguration.into())
    );
    assert_value(&provider, "RUST_LOCAL", "fixture environment").await;
}

async fn assert_value(provider: &Env, key: &str, expected: &str) {
    let value = provider.get(key).await.unwrap().unwrap();
    assert!(
        value.expose() == expected,
        "configured fixture value is incorrect"
    );
    assert_eq!(format!("{value:?}"), "[REDACTED]");
}

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-env-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
