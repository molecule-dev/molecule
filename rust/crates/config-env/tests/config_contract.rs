use std::{process::Command, sync::Arc};

use molecule_api::{
    bond::Registry,
    config::{CONFIG, Config, ConfigError, ConfigProvider, Kind, Schema},
    secrets::SecretValue,
};
use molecule_api_config_env::Env;
use serde_json::{Value, json};

#[test]
fn env_config_keeps_overrides_scoped_and_provides_exact_typed_casts() {
    let registry = Registry::default();
    assert!(!Config::is_bonded(&registry));
    assert!(matches!(
        Config::from_registry(&registry),
        Err(ConfigError::MissingProvider(_))
    ));
    let provider = Arc::new(Env::default());
    registry.bond(CONFIG, provider.clone());
    assert!(Config::is_bonded(&registry));
    let config = Config::from_registry(&registry).unwrap();
    let prefix = format!("RUST_MOLECULE_CONFIG_CONFORMANCE_{}", std::process::id());
    let key = |suffix| format!("{prefix}_{suffix}");
    let secret = key("SECRET");
    let number = key("NUMBER");
    let explicit_default = Some(SecretValue::new("rust-default-fixture"));
    assert_eq!(
        config.get(&secret, explicit_default).unwrap().expose(),
        "rust-default-fixture"
    );
    assert!(matches!(
        config.required(&secret),
        Err(ConfigError::MissingValue(_))
    ));
    config.set(&secret, &json!("rust-private-fixture")).unwrap();
    assert_eq!(
        config.required(&secret).unwrap().expose(),
        "rust-private-fixture"
    );
    assert!(config.values().contains_key(&secret));
    assert!(!format!("{:?}", config.values()).contains("rust-private-fixture"));
    assert!(std::env::var_os(&secret).is_none());
    assert!(Env::default().get(&secret).is_none());
    let mut command = Command::new("rust-config-fixture");
    provider.apply_to(&mut command);
    assert!(
        command
            .get_envs()
            .any(|(name, value)| name == secret.as_str()
                && value.is_some_and(|value| value == "rust-private-fixture"))
    );
    assert_eq!(
        provider.set("rust=invalid", &json!("no")),
        Err(ConfigError::InvalidOverride)
    );
    for (raw, expected) in [
        ("  ", 0.0),
        ("0x2a", 42.0),
        ("0o52", 42.0),
        ("0b101010", 42.0),
        ("4.2e1", 42.0),
        ("+Infinity", f64::INFINITY),
    ] {
        provider.set(&number, &json!(raw)).unwrap();
        assert_eq!(config.number(&number, None), Some(expected));
    }
    provider.set(&number, &json!("inf")).unwrap();
    assert_eq!(config.number(&number, Some(99.0)), Some(99.0));
    let boolean = key("BOOL");
    for (raw, value) in [
        ("YeS", true),
        ("1", true),
        (" true ", false),
        ("false", false),
    ] {
        provider.set(&boolean, &json!(raw)).unwrap();
        assert_eq!(config.boolean(&boolean, None), Some(value));
    }
    let encoded = key("JSON");
    provider.set(&encoded, &json!("{\"value\":42}")).unwrap();
    assert_eq!(
        config.json::<Value>(&encoded, None),
        Some(json!({"value":42}))
    );
    provider.set(&encoded, &json!({"value":true})).unwrap();
    assert_eq!(
        config.required(&encoded).unwrap().expose(),
        "[object Object]"
    );
    assert_eq!(
        config.json::<Value>(&encoded, Some(Value::Null)),
        Some(Value::Null)
    );
}

#[test]
fn env_config_scopes_explicit_bindings_to_the_application_and_its_children() {
    let name = "RUST_CONFIG_ONLY";
    let empty = "RUST_CONFIG_EMPTY";
    let environment = [
        (name.to_owned(), SecretValue::new("rust-original")),
        (empty.to_owned(), SecretValue::new("")),
    ]
    .into_iter()
    .collect();
    let provider = Env::from_values(environment).unwrap();
    let inherited = Env::default().has(name);
    assert!(provider.get("PATH").is_none());
    assert_eq!(provider.get_all().len(), 2);
    assert!(provider.has(empty));
    provider.set(name, &json!(["rust-updated", 7])).unwrap();
    assert!(
        provider
            .get(name)
            .is_some_and(|value| value.expose() == "rust-updated,7")
    );
    assert_eq!(Env::default().has(name), inherited);
    assert!(matches!(
        Env::from_values(
            [("rust=invalid".to_owned(), SecretValue::new("rust-fixture"))]
                .into_iter()
                .collect()
        ),
        Err(ConfigError::InvalidOverride)
    ));

    #[cfg(unix)]
    {
        let mut child = Command::new("/usr/bin/env");
        provider.apply_to(&mut child);
        let result = child.output().unwrap();
        assert!(result.status.success());
        let stdout = String::from_utf8(result.stdout).unwrap();
        assert_eq!(stdout.lines().count(), 2);
        assert!(
            stdout
                .lines()
                .any(|line| line == "RUST_CONFIG_ONLY=rust-updated,7")
        );
        assert!(stdout.lines().any(|line| line == "RUST_CONFIG_EMPTY="));
    }
}

#[test]
fn core_config_resolves_bonds_and_keeps_required_provider_behavior() {
    struct ReadOnly;
    impl ConfigProvider for ReadOnly {
        fn get(&self, _: &str) -> Option<SecretValue> {
            None
        }
        fn get_all(&self) -> molecule_api::config::Values {
            Default::default()
        }
        fn required(&self, key: &str) -> Result<SecretValue, ConfigError> {
            if key == "rust-required-fixture" {
                Ok(SecretValue::new("rust-provider-policy"))
            } else {
                Err(ConfigError::MissingValue(key.to_owned()))
            }
        }
    }
    let registry = Registry::default();
    registry.bond(CONFIG, Arc::new(ReadOnly));
    let bonded = Config::from_registry(&registry).unwrap();
    assert!(bonded.get("rust-required-fixture", None).is_none());
    assert_eq!(
        bonded.required("rust-required-fixture").unwrap().expose(),
        "rust-provider-policy"
    );
    assert_eq!(bonded.validate(&[]), Err(ConfigError::Unsupported));
    assert_eq!(
        bonded.set("rust-write", &json!("unsupported")),
        Err(ConfigError::Unsupported)
    );
    let replacement = Arc::new(Env::default());
    replacement
        .set("rust-required-fixture", &json!("rust-replacement"))
        .unwrap();
    registry.bond(CONFIG, replacement);
    let current = Config::from_registry(&registry).unwrap();
    assert_eq!(
        current.required("rust-required-fixture").unwrap().expose(),
        "rust-replacement"
    );
}

#[test]
fn env_config_validates_required_bounds_patterns_and_enums_without_secret_echo() {
    let prefix = format!("RUST_MOLECULE_CONFIG_VALIDATION_{}", std::process::id());
    let key = |suffix| format!("{prefix}_{suffix}");
    let provider = Env::default();
    for (suffix, raw) in [
        ("PORT", "900"),
        ("BOOL", "yes"),
        ("JSON", "{"),
        ("SECRET", "rust-private-value"),
    ] {
        provider.set(&key(suffix), &json!(raw)).unwrap();
    }
    let schema = [
        Schema {
            key: key("MISSING"),
            required: true,
            default_value: Some(json!(1)),
            ..Schema::default()
        },
        Schema {
            key: key("PORT"),
            kind: Some(Kind::Number),
            min: Some(1000.0),
            max: Some(9999.0),
            ..Schema::default()
        },
        Schema {
            key: key("BOOL"),
            kind: Some(Kind::Boolean),
            ..Schema::default()
        },
        Schema {
            key: key("JSON"),
            kind: Some(Kind::Json),
            ..Schema::default()
        },
        Schema {
            key: key("SECRET"),
            secret: true,
            pattern: Some("^rust-other-value$".to_owned()),
            allowed: Some(vec![json!("rust-other-value")]),
            ..Schema::default()
        },
    ];
    let validation = provider.validate(&schema).unwrap();
    assert!(!validation.valid);
    assert_eq!(validation.errors.len(), 6);
    assert!(validation.warnings.is_empty());
    assert!(
        validation.errors[1]
            .message
            .ends_with("must be at least 1000.")
    );
    assert!(
        validation.errors[2]
            .message
            .ends_with("must be a boolean (true/false/1/0).")
    );
    assert!(
        validation.errors[3]
            .message
            .ends_with("must be valid JSON.")
    );
    let encoded = serde_json::to_string(&validation).unwrap();
    assert!(!encoded.contains("rust-private-value"));
    assert!(!encoded.contains("rust-other-value"));
    assert!(encoded.contains("[REDACTED]"));
    assert!(matches!(
        provider.validate(&[Schema {
            key: key("SECRET"),
            pattern: Some("[".to_owned()),
            ..Schema::default()
        }]),
        Err(ConfigError::InvalidPattern(_))
    ));
}
