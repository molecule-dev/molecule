use std::{path::PathBuf, time::Duration};

use molecule_api::{
    agent_run::{ExitStatus, Options},
    secrets::SecretValue,
};
use molecule_api_agent_runtime_claude_code::ClaudeCli;

#[cfg(unix)]
#[tokio::test]
async fn claude_cli_invokes_with_tools_disabled_and_redacts_the_output() {
    let scratch = tempfile::tempdir().unwrap();
    let executable = scratch.path().join("rust-claude-cli");
    fixture(
        &executable,
        r#"#!/bin/sh
set -eu
test -n "${CLAUDE_CONFIG_DIR:-}"
test -z "${GITHUB_TOKEN:-}"
test "${ANTHROPIC_API_KEY:-}" = "rust-llm-fixture"
test "$*" = '--print --bare --restricted --no-chrome --disable-slash-commands --tools  --no-session-persistence --strict-mcp-config --mcp-config {"mcpServers":{}} --setting-sources  --permission-mode plan --output-format json --model rust-test-model'
IFS= read -r prompt
test "$prompt" = "rust fixture prompt"
printf '%s\n' '{"type":"result","result":"rust-llm-fixture and API_TOKEN=instance-value","usage":{"input_tokens":8,"output_tokens":4}}'
"#,
    );
    let options = options();
    let result = ClaudeCli::new(executable)
        .unwrap()
        .ask(
            "rust-test-model",
            "rust fixture prompt\n",
            &options,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    assert_eq!(result.status, ExitStatus::Completed);
    assert_eq!(result.output, "[REDACTED] and API_TOKEN=[REDACTED]");
    assert_eq!(result.usage.unwrap().output_tokens, 4);
}

#[cfg(unix)]
#[tokio::test]
async fn claude_cli_bounds_runtime_and_aborts_before_spawning_when_cancelled() {
    let scratch = tempfile::tempdir().unwrap();
    let executable = scratch.path().join("rust-claude-cli");
    fixture(&executable, "#!/bin/sh\nexec sleep 3\n");
    let options = options();
    let runner = ClaudeCli::new(executable).unwrap();
    let result = runner
        .ask(
            "rust-test-model",
            "rust fixture",
            &options,
            Duration::from_millis(25),
        )
        .await
        .unwrap();
    assert_eq!(result.status, ExitStatus::Timeout);
    assert!(result.output.is_empty());
    options.cancellation.cancel();
    let result = runner
        .ask(
            "rust-test-model",
            "rust fixture",
            &options,
            Duration::from_secs(1),
        )
        .await
        .unwrap();
    assert_eq!(result.status, ExitStatus::Cancelled);
}

#[tokio::test]
#[ignore = "needs the pinned native Claude Code CLI and an authorized Anthropic key"]
async fn claude_cli_live_returns_structured_usage_from_anthropic_with_tools_disabled() {
    let executable = PathBuf::from(
        std::env::var_os("MOLECULE_TEST_CLAUDE_CLI")
            .expect("configure the pinned Claude Code executable"),
    );
    let key = std::env::var("ANTHROPIC_API_KEY").expect("configure the isolated Anthropic binding");
    let mut options = Options::default();
    options
        .env
        .insert("ANTHROPIC_API_KEY".into(), SecretValue::new(key));
    let runner = ClaudeCli::new(executable).unwrap();
    let result = runner
        .ask(
            "claude-haiku-4-5",
            "Reply with the single literal word RUST-LIVE.\n",
            &options,
            Duration::from_secs(55),
        )
        .await
        .expect("native Claude invocation returned a structured result");
    assert_eq!(result.status, ExitStatus::Completed);
    assert!(
        result.output.contains("RUST-LIVE"),
        "the synthetic answer must match"
    );
    assert!(
        result
            .usage
            .is_some_and(|usage| usage.input_tokens > 0 && usage.output_tokens > 0)
    );
}

#[cfg(unix)]
fn options() -> Options {
    let mut options = Options::default();
    options.env.insert(
        "ANTHROPIC_API_KEY".into(),
        SecretValue::new("rust-llm-fixture"),
    );
    options
        .env
        .insert("GITHUB_TOKEN".into(), SecretValue::new("rust-git-fixture"));
    options
}

#[cfg(unix)]
fn fixture(path: &std::path::Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
}
