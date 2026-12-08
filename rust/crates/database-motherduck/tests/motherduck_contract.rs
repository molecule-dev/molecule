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
