use std::{path::PathBuf, time::Duration};

use molecule_api::{
    agent_run::{ExitStatus, Options},
    secrets::SecretValue,
};
use molecule_api_agent_runtime_pi::{PiCli, resolve_model, summarize_events};

#[test]
fn pi_parses_type_script_jsonl_without_splitting_unicode_content() {
    let success = summarize_events(include_bytes!("../../../../packages/api/bonds/agent-runtime/pi/src/__tests__/fixtures/success-synthetic.jsonl")).unwrap();
    assert!(success.saw_session_header);
    assert!(success.settled);
    assert!(success.last_text.contains('\u{2028}'));
    assert!(success.usage.unwrap().output_tokens > 0);
    let failure = summarize_events(include_bytes!("../../../../packages/api/bonds/agent-runtime/pi/src/__tests__/fixtures/error-401-v1.0.0.jsonl")).unwrap();
    assert!(failure.saw_session_header);
    assert!(failure.failed);

    let model = resolve_model("claude-haiku-4-5-20251001").unwrap();
    assert_eq!(model.qualified, "anthropic/claude-haiku-4-5-20251001");
    assert!(resolve_model("openrouter/vendor/model:high").is_ok());
    assert!(resolve_model("unqualified").is_err());
    assert!(resolve_model("unconfigured/my-model").is_err());
}

#[tokio::test]
async fn pi_uses_restricted_flags_for_an_opaque_child_process_and_redacts_echoes() {
    let Some(node) = find_node() else {
        return;
    };
    let scratch = tempfile::tempdir().unwrap();
    let entry = scratch.path().join("fixture.mjs");
    std::fs::write(
        &entry,
        r#"
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
for (const flag of ['--print', '--no-tools', '--no-extensions', '--offline',
                    '--no-context-files', '--no-approve', '--no-session']) {
  if (!args.includes(flag)) process.exit(11);
}
if (process.env.OPENAI_API_KEY || readFileSync(0, 'utf8') !== 'count fixture') process.exit(12);
console.log(JSON.stringify({type:'session',version:3}));
console.log(JSON.stringify({type:'message_end',message:{
  role:'assistant', provider:'anthropic', model:'claude-haiku-4-5-20251001',
  stopReason:'stop', content:[{type:'text',text:'reply '+process.env.ANTHROPIC_API_KEY}],
  usage:{input:5,output:3,cacheRead:4,cacheWrite:2}
}}));
console.log(JSON.stringify({type:'agent_settled'}));
"#,
    )
    .unwrap();
    let cli = PiCli::new(node, entry).unwrap();
    let mut options = Options::default();
    let synthetic = "rust-disposable-private-material-000001";
    options
        .env
        .insert("ANTHROPIC_API_KEY".into(), SecretValue::new(synthetic));
    options.env.insert(
        "OPENAI_API_KEY".into(),
        SecretValue::new("other-disposable-fixture"),
    );
    let reply = cli
        .ask(
            "claude-haiku-4-5-20251001",
            "count fixture",
            &options,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert_eq!(reply.status, ExitStatus::Completed);
    assert!(!reply.output.contains(synthetic));
    assert!(reply.output.contains("[REDACTED]"));
    let usage = reply.usage.unwrap();
    assert_eq!(usage.input_tokens, 5);
    assert_eq!(usage.cache_read_tokens, Some(4));
    options.cancellation.cancel();
    let reply = cli
        .ask(
            "claude-haiku-4-5-20251001",
            "count fixture",
            &options,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert_eq!(reply.status, ExitStatus::Cancelled);
}

#[tokio::test]
#[ignore = "requires pinned official Pi CLI and a configured Anthropic sandbox key"]
async fn pi_cli_live_runs_text_only_against_the_configured_anthropic_sandbox() {
    let node = find_node().expect("configure the trusted Node executable");
    let entry = PathBuf::from(
        std::env::var_os("MOLECULE_TEST_PI_JS").expect("configure the pinned Pi entry point"),
    );
    let cli = PiCli::new(node, entry).unwrap();
    let key = std::env::var("ANTHROPIC_API_KEY").expect("configure the Anthropic sandbox binding");
    let mut options = Options::default();
    options
        .env
        .insert("ANTHROPIC_API_KEY".into(), SecretValue::new(key));
    let reply = cli
        .ask(
            "claude-haiku-4-5-20251001",
            "Reply with exactly this synthetic token and nothing else: rust-pi-contract-ok",
            &options,
            Duration::from_secs(45),
        )
        .await
        .unwrap_or_else(|_| panic!("Pi sandbox request did not return its structured result"));
    assert_eq!(reply.status, ExitStatus::Completed);
    assert!(reply.output.contains("rust-pi-contract-ok"));
    let usage = reply.usage.expect("the real model reported usage");
    assert!(usage.output_tokens > 0);
}

fn find_node() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join("node"))
        .find(|path| path.is_absolute() && path.is_file())
}
