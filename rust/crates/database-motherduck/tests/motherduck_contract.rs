use std::path::PathBuf;

use molecule_api::database::ErrorKind;
use molecule_api_database_motherduck::{Config, DatabaseName};

#[test]
fn motherduck_names_do_not_accept_options_or_local_paths() {
    assert_eq!(
        DatabaseName::new("MD:rust-sandbox").unwrap().as_str(),
        "rust-sandbox"
    );
    assert_eq!(
        DatabaseName::new("warehouse_2026").unwrap().as_str(),
        "warehouse_2026"
    );
    for value in [
        "",
        "md:",
        "md:other?motherduck_token=fixture",
        "md:../local",
        "/etc/file",
        "md:unit'--",
        "md:two databases",
    ] {
        assert_eq!(
            DatabaseName::new(value).unwrap_err().kind(),
            ErrorKind::InvalidParameters
        );
    }
}

#[test]
fn motherduck_rejects_invalid_configuration_before_connection() {
    for (directory, token) in [
        (PathBuf::from("relative-extension-folder"), "fixture"),
        (PathBuf::from("/"), ""),
        (PathBuf::from("/"), "fixture\0invalid"),
    ] {
        let result = Config::new(directory, None, token.to_owned());
        assert!(matches!(result, Err(error) if error.kind() == ErrorKind::InvalidParameters));
    }
}

#[test]
fn motherduck_registers_secrets_capabilities_settings_and_redacts_debug() {
    use std::error::Error as _;

    use molecule_api::{
        database::sql_compatibility::{SqlFeature, SqlSupport},
        secrets::{ConfigNotConfigured, Definitions},
    };
    use molecule_api_database_motherduck::{
        DEFAULT_CONNECTION_STRING, DEFAULT_TOKEN_ENV, choose_connection_string, register_secrets,
        sql_capabilities,
    };

    assert_eq!(DEFAULT_TOKEN_ENV, "MOTHERDUCK_TOKEN");
    assert_eq!(DEFAULT_CONNECTION_STRING, "md:");

    let defs = Definitions::default();
    register_secrets(&defs);
    Config::register_secrets(&defs);
    let token_def = defs.get("MOTHERDUCK_TOKEN").expect("MOTHERDUCK_TOKEN");
    assert!(token_def.required);
    assert!(token_def.help_url.is_some());
    let db_def = defs
        .get("MOTHERDUCK_DATABASE")
        .expect("MOTHERDUCK_DATABASE");
    assert!(!db_def.required);
    assert_eq!(db_def.default.as_ref().map(|v| v.expose()), Some("md:"));

    let caps = sql_capabilities();
    assert_eq!(
        caps[&SqlFeature::FkReferentialAction].support,
        SqlSupport::Unsupported
    );
    assert_eq!(
        caps[&SqlFeature::PartialIndex].support,
        SqlSupport::Translated
    );
    assert_eq!(
        caps[&SqlFeature::UniquePartialIndex].support,
        SqlSupport::Translated
    );

    assert_eq!(
        choose_connection_string(Some("md:explicit?session_name=s")),
        "md:explicit?session_name=s"
    );

    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::new(
        dir.path().to_path_buf(),
        Some(DatabaseName::new("md:analytics").unwrap()),
        "secret-motherduck-token".to_owned(),
    )
    .unwrap()
    .with_setting("connection_timeout", "5")
    .unwrap();
    assert_eq!(cfg.connection_string(), "md:analytics");
    assert_eq!(
        cfg.database_name().map(DatabaseName::as_str),
        Some("analytics")
    );
    let debug = format!("{cfg:?}");
    assert!(!debug.contains("secret-motherduck-token"));
    assert!(debug.contains("[REDACTED]"));

    // Reserved security keys cannot be overridden via with_setting.
    for reserved in [
        "enable_external_access",
        "extension_directory",
        "motherduck_token",
        "allowed_directories",
    ] {
        let err = cfg.clone().with_setting(reserved, "true").unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidParameters);
    }

    // Missing token from env carries ConfigNotConfigured (503 config.notConfigured).
    let missing_err = Config::from_env(
        dir.path().to_path_buf(),
        Some("MOLECULE_NONEXISTENT_MD_TOKEN_TEST"),
    );
    if std::env::var("motherduck_token").is_err() {
        let err = missing_err.unwrap_err();
        let source = err
            .source()
            .and_then(|s| s.downcast_ref::<ConfigNotConfigured>())
            .expect("ConfigNotConfigured cause");
        assert_eq!(source.key(), "MOTHERDUCK_TOKEN");
        assert_eq!(source.status_code(), 503);
        assert_eq!(source.error_key(), "config.notConfigured");
    }
}
