use std::{path::Path, process::Command, sync::Arc};

use molecule_api::{
    bond::Registry,
    config::{CONFIG, Config, ConfigError, ConfigProvider, Kind, Schema, parse_number},
    i18n::{I18N, Interpolation, TranslateOptions, Translator, Values},
    secrets::SecretValue,
};
use molecule_api_config_env::Env;
use serde_json::{Value, json};

struct ConfigTranslations(&'static str);

#[test]
#[ignore = "requires installing the exact published environment configuration bond"]
fn env_config_pattern_checks_match_published_lookarounds_and_backreferences() {
    let module = std::env::var_os("MOLECULE_TEST_CONFIG_ENV_JS_MODULE")
        .expect("set MOLECULE_TEST_CONFIG_ENV_JS_MODULE to the published entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/config-env-reference.mjs");
    let cases = [
        (r"^[a-z]+-\d{2}$", "rust-42"),
        (r"^[a-z]+-\d{2}$", "rust-text"),
        (r"^(?=rust-)(?!.*-staging$)[a-z-]+$", "rust-production"),
        (r"^(?=rust-)(?!.*-staging$)[a-z-]+$", "rust-staging"),
        (r"(?<=rust-)(?<region>[a-z]+)-\k<region>$", "rust-west-west"),
        (r"(?<=rust-)(?<region>[a-z]+)-\k<region>$", "rust-west-east"),
        ("[", "rust-invalid-pattern-fixture"),
    ];
    let output = Command::new("node")
        .arg(fixture)
        .arg(module)
        .arg(serde_json::to_string(&cases).unwrap())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published environment validation fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let actual = cases.map(|(pattern, value)| {
        let provider =
            Env::from_values([("RUST_PATTERN".into(), SecretValue::new(value))].into()).unwrap();
        let schema = Schema {
            key: "RUST_PATTERN".into(),
            pattern: Some(pattern.to_owned()),
            ..Schema::default()
        };
        match provider.validate(&[schema]) {
            Ok(validation) => json!(validation),
            Err(ConfigError::InvalidPattern(key)) => {
                assert_eq!(key, "RUST_PATTERN");
                json!({"invalidPattern": true})
            }
            Err(error) => panic!("unexpected validation failure: {error}"),
        }
    });
    assert_eq!(json!(actual), reference);
}

#[test]
#[ignore = "requires installing the exact published environment configuration bond"]
fn env_config_numeric_constraints_match_published_radix_and_decimal_coercion() {
    let module = std::env::var_os("MOLECULE_TEST_CONFIG_ENV_JS_MODULE")
        .expect("set MOLECULE_TEST_CONFIG_ENV_JS_MODULE to the published entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/config-env-reference.mjs");
    let cases = [
        "-0",
        "\u{feff}3.25e-4",
        "Infinity",
        "-Infinity",
        "\u{0085}17",
        "0x10000000000000801",
        "0x10000000000000800",
        "0x10000000000001800",
        "0x2000000000000100001",
        "0o10000000000000000040000001",
        "0x",
        "0x+ff",
        "-0b1",
        "0o8",
        &format!("0b1{}1{}1", "0".repeat(52), "0".repeat(14)),
        &format!("0x{}", "f".repeat(256)),
        &format!("0b1{}", "0".repeat(1024)),
        &format!("0b1{}X", "0".repeat(1024)),
    ];
    let output = Command::new("node")
        .arg(fixture)
        .arg(module)
        .arg(serde_json::to_string(&cases).unwrap())
        .arg("number")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published number validation fixture failed"
    );
    let reference: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reference.len(), cases.len());
    for (raw, expected) in cases.into_iter().zip(reference) {
        let bits = expected["bits"]
            .as_str()
            .map(|hex| u64::from_str_radix(hex, 16).unwrap());
        assert_eq!(parse_number(raw).map(f64::to_bits), bits, "{raw}");
        let key = "RUST_NUMBER";
        let provider = Env::from_values([(key.to_owned(), SecretValue::new(raw))].into()).unwrap();
        let bound = bits.map(f64::from_bits);
        let schema = Schema {
            key: key.to_owned(),
            kind: Some(Kind::Number),
            min: bound,
            max: bound,
            ..Schema::default()
        };
        assert_eq!(
            json!(provider.validate(&[schema]).unwrap()),
            expected["validation"],
            "{raw}"
        );
    }
}

impl Translator for ConfigTranslations {
    fn translate(&self, key: &str, values: Option<&Values>, _: TranslateOptions<'_>) -> String {
        let values = values.unwrap();
        let name = match &values["key"] {
            Interpolation::Text(name) => name,
            _ => panic!("the diagnostic configuration name must be text"),
        };
        let detail = values.get("pattern").or_else(|| values.get("values"));
        if let Some(detail) = detail {
            assert_eq!(detail, &Interpolation::Text("[REDACTED]".to_owned()));
        }
        format!("{} {key} {name}", self.0)
    }
}

#[test]
fn env_config_localizes_diagnostics_in_the_app_registry_without_revealing_secrets() {
    let registry = Arc::new(Registry::default());
    let env = Arc::new(
        Env::from_values(Default::default())
            .unwrap()
            .with_registry(&registry),
    );
    registry.bond(CONFIG, env.clone());
    let missing = env.required("RUST_REFERENCE_MISSING").unwrap_err();
    assert_eq!(
        env.format_error(&missing),
        "Required configuration 'RUST_REFERENCE_MISSING' is not set."
    );
    registry.bond(I18N, Arc::new(ConfigTranslations("rust-initial-locale")));
    assert_eq!(
        env.format_error(&missing),
        "rust-initial-locale config.error.required RUST_REFERENCE_MISSING"
    );
    env.set("RUST_REFERENCE_SECRET", &json!("rust-secret-fixture-value"))
        .unwrap();
    registry.bond(I18N, Arc::new(ConfigTranslations("rust-updated-locale")));
    let output = env
        .validate(&[
            Schema {
                key: "RUST_REFERENCE_MISSING".to_owned(),
                required: true,
                ..Schema::default()
            },
            Schema {
                key: "RUST_REFERENCE_SECRET".to_owned(),
                secret: true,
                pattern: Some("^rust-other-value$".to_owned()),
                allowed: Some(vec![json!("rust-other-value")]),
                ..Schema::default()
            },
        ])
        .unwrap();
    assert_eq!(
        output
            .errors
            .iter()
            .map(|entry| entry.message.as_str())
            .collect::<Vec<_>>(),
        [
            "rust-updated-locale config.error.required RUST_REFERENCE_MISSING",
            "rust-updated-locale config.error.patternMismatch RUST_REFERENCE_SECRET",
            "rust-updated-locale config.error.invalidEnum RUST_REFERENCE_SECRET",
        ]
    );
    let weak_registry = Arc::downgrade(&registry);
    drop(registry);
    assert!(weak_registry.upgrade().is_none());
    assert_eq!(
        env.format_error(&missing),
        "Required configuration 'RUST_REFERENCE_MISSING' is not set."
    );
}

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
fn env_config_coerces_json_values_and_validates_raw_json_like_typescript() {
    let provider = Env::from_values(Default::default()).unwrap();
    let key = "RUST_JSON_VALUE";
    for (value, expected) in [
        (json!(-0.0), "0"),
        (json!(3.0), "3"),
        (json!(1e-7), "1e-7"),
        (json!(1e21), "1e+21"),
        (json!(9_007_199_254_740_993_u64), "9007199254740992"),
        (
            json!([null, [1.0, null, -0.0], {"unused":true}]),
            ",1,,0,[object Object]",
        ),
    ] {
        provider.set(key, &value).unwrap();
        assert_eq!(provider.required(key).unwrap().expose(), expected);
    }
    let schema = [Schema {
        key: key.to_owned(),
        kind: Some(Kind::Json),
        ..Schema::default()
    }];
    for (raw, valid) in [
        (r#"{"x":[1e400,"\uD800",-0]}"#, true),
        (r#""\uD800""#, true),
        (r#"{"x":0,}"#, false),
        (r#""\u0xyz""#, false),
        ("01", false),
    ] {
        provider.set(key, &json!(raw)).unwrap();
        assert_eq!(provider.validate(&schema).unwrap().valid, valid, "{raw}");
    }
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
