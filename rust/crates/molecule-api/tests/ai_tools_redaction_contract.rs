use molecule_api::{
    agent_run::Credentials,
    ai_tools::{
        added_redaction_mask, redact_run_output, redact_secrets, redact_secrets_in_code,
        shell_quote, strip_control_chars,
    },
    secrets::SecretValue,
};

#[test]
fn ai_tools_redact_log_values_without_changing_json_versions_or_source_code() {
    let dump = "PORT=8080\r\nwarn: DATABASE_URL=postgres://synthetic\n{ \"apiToken\": \"synthetic\" }\n'apiKey': 'truncated\n@fixture/app-auth: \"1.2.0\"\n";
    assert_eq!(
        redact_secrets(dump),
        "PORT=8080\r\nwarn: DATABASE_URL=[REDACTED]\n{ \"apiToken\": \"[REDACTED]\" }\n'apiKey': '[REDACTED]'\n@fixture/app-auth: \"1.2.0\"\n"
    );
    let source = "export DB_PWD=synthetic\nconst TEST_PASSWORD = 'fixture'\n      <Input auth={authClient} autoComplete=\"current-password\" />\n  passwordLabel: 'Choose a password'";
    assert_eq!(
        redact_secrets_in_code(source),
        source.replace("DB_PWD=synthetic", "DB_PWD=[REDACTED]")
    );
    assert_eq!(
        redact_secrets("author='alice'\nauth={client}\npassword: \"new-password\""),
        "author='alice'\nauth={client}\npassword: \"new-password\""
    );
    assert_eq!(
        redact_secrets("\"@fixture/app-auth\": \"1.2.0\"\nauthors: 'Ada'"),
        "\"@fixture/app-auth\": \"1.2.0\"\nauthors: 'Ada'"
    );
}

#[test]
fn ai_tools_scrub_exact_run_credentials_and_detect_added_redaction_masks() {
    let credentials = Credentials::from([
        ("SHORT".into(), SecretValue::new("rust-fixture")),
        ("LONG".into(), SecretValue::new("rust-fixture-suffix")),
        ("CONTROL".into(), SecretValue::new("rust-control\0fixture")),
    ]);
    assert_eq!(
        redact_run_output(
            "fixture: rust-fixture-suffix, then rust-fixture\0\nAPI_TOKEN=some-value",
            &credentials
        ),
        "fixture: [REDACTED], then [REDACTED]\nAPI_TOKEN=[REDACTED]"
    );
    assert_eq!(
        redact_run_output(
            "[status] rust-\x1b[31mfixture\x1b[0m-suffix, rust-fix\x07ture, rust-controlfixture",
            &credentials,
        ),
        "[status] [REDACTED], [REDACTED], [REDACTED]"
    );
    assert_eq!(
        added_redaction_mask("A=[REDACTED] B='[REDACTED]'", "A=[REDACTED]"),
        Some("'[REDACTED]'")
    );
    assert_eq!(added_redaction_mask("prose [REDACTED] literal", ""), None);
    assert_eq!(strip_control_chars("t\t\0\n"), "t\t\n");
    assert_eq!(
        shell_quote("rust it’s 'safe'"),
        "'rust it’s '\\''safe'\\'''"
    );
}

#[test]
fn ai_tools_redact_signed_download_urls_in_runtime_output() {
    let logs = concat!(
        "Get \"https://logs.example.invalid/job?se=600&sig=rust-azure%3D&scope=read#log\": refused\n",
        "(https://storage.example.invalid/item?X-Amz-Signature=rust-aws&expires=600) ",
        "https://objects.example.invalid/download?%58-Goog-Signature=rust-google&style=raw\n",
        "sig=ordinary-output\n",
    );
    let expected = concat!(
        "Get \"https://logs.example.invalid/job?se=600&sig=[REDACTED]&scope=read#log\": refused\n",
        "(https://storage.example.invalid/item?X-Amz-Signature=[REDACTED]&expires=600) ",
        "https://objects.example.invalid/download?%58-Goog-Signature=[REDACTED]&style=raw\n",
        "sig=ordinary-output\n",
    );
    assert_eq!(redact_run_output(logs, &Credentials::default()), expected);
    assert_eq!(redact_secrets(expected), expected);

    let signed = "https://storage.example.invalid/item?Signature=rust-cloudfront&X-Amz-Security-Token=rust-session";
    let sanitized = redact_secrets(signed);
    assert!(sanitized.contains("Signature=[REDACTED]"));
    assert!(sanitized.contains("X-Amz-Security-Token=[REDACTED]"));
    assert!(!sanitized.contains("rust-cloudfront") && !sanitized.contains("rust-session"));

    let source = "const fixture = 'https://example.invalid/?sig=rust-signature-placeholder'";
    assert_eq!(redact_secrets_in_code(source), source);
}

#[test]
fn ai_tools_redaction_handles_case_insensitive_export_type_boundaries_and_multiline_keys() {
    assert_eq!(
        redact_secrets_in_code("EXPORT SECRET=synthetic\nExport DB_PASSWORD=fixture"),
        "EXPORT SECRET=[REDACTED]\nExport DB_PASSWORD=[REDACTED]"
    );
    assert_eq!(
        redact_secrets(
            "subtype password: \"synthetic\"\nprototype\"apiToken\": \"fixture\"\ncontent_type secret: 'val'"
        ),
        "subtype password: \"[REDACTED]\"\nprototype\"apiToken\": \"[REDACTED]\"\ncontent_type secret: '[REDACTED]'"
    );
    assert_eq!(
        redact_secrets("type AuthState = 'authenticated' | 'guest'\nexport type Mode = 'password'"),
        "type AuthState = 'authenticated' | 'guest'\nexport type Mode = 'password'"
    );
    assert_eq!(
        redact_secrets("\"my password\": \"synthetic\"\napiToken:\n  \"multiline-secret\""),
        "\"my password\": \"[REDACTED]\"\napiToken:\n  \"[REDACTED]\""
    );
    assert_eq!(
        redact_secrets(
            "\"password\": \"\"\n\"jsonwebtoken\": \"9.0.2\"\nAUTHOR=alice\nAUTHORIZATION=Bearer synthetic"
        ),
        "\"password\": \"\"\n\"jsonwebtoken\": \"9.0.2\"\nAUTHOR=alice\nAUTHORIZATION=[REDACTED]"
    );
    assert_eq!(
        added_redaction_mask("KEY = [REDACTED]", ""),
        Some("= [REDACTED]")
    );
    assert_eq!(added_redaction_mask("A=[REDACTED]", "A=[REDACTED]"), None);
}
