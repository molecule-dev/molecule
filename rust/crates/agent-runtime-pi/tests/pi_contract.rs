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

#[test]
fn pi_events_and_model_catalog_match_typescript_contract() {
    use molecule_api_agent_runtime_pi::{
        PiProviderAccess, default_model_map, default_providers, resolve_pi_model,
        split_jsonl_records, summarize_pi_events,
    };

    let records = split_jsonl_records("{\"a\":\"x\u{2028}y\"}\r\n{\"b\":\"p\u{2029}q\"}\n\n");
    assert_eq!(
        records,
        vec!["{\"a\":\"x\u{2028}y\"}", "{\"b\":\"p\u{2029}q\"}"]
    );

    let success_raw = include_str!(
        "../../../../packages/api/bonds/agent-runtime/pi/src/__tests__/fixtures/success-synthetic.jsonl"
    );
    assert_eq!(split_jsonl_records(success_raw).len(), 18);
    let success = summarize_pi_events(success_raw);
    assert!(success.saw_session_header);
    assert!(success.settled);
    assert_eq!(success.last_stop_reason.as_deref(), Some("stop"));
    assert_eq!(success.last_text, "Done \u{2028} the sum now adds.");
    let usage = success.usage.unwrap();
    assert_eq!(usage.input_tokens, 2900);
    assert_eq!(usage.output_tokens, 140);
    assert_eq!(usage.cache_read_tokens, Some(1100));
    assert_eq!(usage.cache_creation_tokens, Some(1100));
    assert!(success.lines.contains(&"[pi] edit src/math.ts".to_owned()));
    assert!(
        success
            .lines
            .contains(&"[pi] context compacted (threshold)".to_owned())
    );
    assert_eq!(success.unparsed, 0);

    let error_raw = include_str!(
        "../../../../packages/api/bonds/agent-runtime/pi/src/__tests__/fixtures/error-401-v1.0.0.jsonl"
    );
    let err = summarize_pi_events(error_raw);
    assert!(err.saw_session_header);
    assert!(err.settled);
    assert_eq!(err.last_stop_reason.as_deref(), Some("error"));
    assert!(err.last_error_message.as_deref().unwrap().contains("401"));
    assert_eq!(err.answered_by, vec!["anthropic/claude-haiku-4-5"]);
    assert!(
        err.lines
            .iter()
            .any(|line| line.starts_with("[pi] assistant error"))
    );

    let retry_failed = summarize_pi_events(
        "{\"type\":\"auto_retry_start\",\"attempt\":1,\"maxAttempts\":3,\"errorMessage\":\"529 overloaded\"}\n\
         {\"type\":\"auto_retry_end\",\"success\":false,\"attempt\":3,\"finalError\":\"529 overloaded\"}\n\
         {\"type\":\"agent_settled\"}",
    );
    assert_eq!(
        retry_failed.retry_failure.as_deref(),
        Some("529 overloaded")
    );
    let retry_recovered = summarize_pi_events(
        "{\"type\":\"auto_retry_end\",\"success\":false,\"finalError\":\"x\"}\n\
         {\"type\":\"auto_retry_end\",\"success\":true,\"attempt\":2}",
    );
    assert!(retry_recovered.retry_failure.is_none());

    let unparsed = summarize_pi_events("not json\n{\"type\":\"agent_settled\"}\n");
    assert_eq!(unparsed.unparsed, 1);
    assert!(!unparsed.saw_session_header);
    assert!(unparsed.settled);

    let mut map = default_model_map();
    let mut providers = default_providers();
    for (id, expected_provider, expected_model, expected_key, expected_host) in [
        (
            "minimax-m3",
            "minimax",
            "MiniMax-M3",
            "MINIMAX_API_KEY",
            "api.minimax.io",
        ),
        (
            "minimax-m3.1-flash",
            "minimax",
            "MiniMax-M3.1-Flash",
            "MINIMAX_API_KEY",
            "api.minimax.io",
        ),
        (
            "minimax-m4",
            "minimax",
            "MiniMax-M4",
            "MINIMAX_API_KEY",
            "api.minimax.io",
        ),
        (
            "gpt-6.3-astra",
            "openai",
            "gpt-6.3-astra",
            "OPENAI_API_KEY",
            "api.openai.com",
        ),
        (
            "gpt-6.2-sol",
            "openai",
            "gpt-6.2-sol",
            "OPENAI_API_KEY",
            "api.openai.com",
        ),
        (
            "gpt-6.2-astra",
            "openai",
            "gpt-6.2-astra",
            "OPENAI_API_KEY",
            "api.openai.com",
        ),
        (
            "gemini-4-neon",
            "google",
            "gemini-4-neon",
            "GEMINI_API_KEY",
            "generativelanguage.googleapis.com",
        ),
        (
            "deepseek-v4-flash",
            "deepseek",
            "deepseek-v4-flash",
            "DEEPSEEK_API_KEY",
            "api.deepseek.com",
        ),
        (
            "kimi-k3.1-pro",
            "moonshotai",
            "kimi-k3.1-pro",
            "MOONSHOT_API_KEY",
            "api.moonshot.ai",
        ),
    ] {
        let resolved = resolve_pi_model(id, &map, &providers).unwrap();
        assert_eq!(resolved.provider, expected_provider);
        assert_eq!(resolved.model, expected_model);
        assert_eq!(resolved.access.key_env, expected_key);
        assert_eq!(resolved.access.host, expected_host);
    }
    let thinking = resolve_pi_model("anthropic/claude-opus-5-5:high", &map, &providers).unwrap();
    assert_eq!(thinking.qualified, "anthropic/claude-opus-5-5:high");
    assert!(
        resolve_pi_model("glm-5.3", &map, &providers)
            .unwrap_err()
            .contains("no Pi mapping")
    );
    assert!(
        resolve_pi_model("zai/glm-5.3", &map, &providers)
            .unwrap_err()
            .contains("provider \"zai\"")
    );

    map.insert("custom-alias".into(), "custom/model-1".into());
    providers.insert(
        "custom".into(),
        PiProviderAccess::new("CUSTOM_KEY", "api.custom.test"),
    );
    let custom = resolve_pi_model("custom-alias", &map, &providers).unwrap();
    assert_eq!(custom.qualified, "custom/model-1");
    assert_eq!(custom.access.host, "api.custom.test");
}

#[tokio::test]
async fn pi_agent_runtime_runs_in_sandbox_enforces_egress_validates_inputs_and_redacts() {
    use std::{
        collections::{BTreeMap, VecDeque},
        future::Future,
        pin::Pin,
        sync::{Arc, Mutex},
    };

    use molecule_api::{
        agent_run::{Provider as AgentRuntimeProvider, Spec},
        bond::Registry,
        code_sandbox::{
            DirEntry, ExecOptions, ExecResult, FileChangeCallback, Sandbox, SandboxConfig,
            SandboxError, SandboxProvider, Status, set_provider as set_sandbox_provider,
        },
    };
    use molecule_api_agent_runtime_pi::{
        NetworkEnforcer, PiRuntimeConfig, RUNTIME_ALLOWED_HOSTS, create_provider,
    };

    #[derive(Clone, Debug)]
    struct RecordedExec {
        cmd: String,
        env: BTreeMap<String, String>,
    }

    type ProbeOverride = Box<dyn Fn(&str) -> Option<i32> + Send + Sync>;

    struct FakeSandboxState {
        execs: Vec<RecordedExec>,
        exec_results: VecDeque<ExecResult>,
        written: Vec<(String, String)>,
        applied_network: Option<Vec<String>>,
        probe_override: Option<ProbeOverride>,
    }

    struct FakeSandbox {
        id: String,
        state: Arc<Mutex<FakeSandboxState>>,
    }

    impl Sandbox for FakeSandbox {
        fn id(&self) -> &str {
            &self.id
        }
        fn status(&self) -> Status {
            Status::Running
        }
        fn start<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn stop<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn sleep<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn wake<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn exec<'life0, 'life1, 'async_trait>(
            &'life0 self,
            command: &'life1 str,
            opts: Option<ExecOptions>,
        ) -> Pin<Box<dyn Future<Output = Result<ExecResult, SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let cmd = command.to_owned();
            let env = opts.and_then(|o| o.env).unwrap_or_default();
            Box::pin(async move {
                let mut guard = self.state.lock().unwrap();
                guard.execs.push(RecordedExec {
                    cmd: cmd.clone(),
                    env,
                });
                if let Some(at) = cmd.find("fetch('https://") {
                    let rest = &cmd[at + "fetch('https://".len()..];
                    let host = rest.split('/').next().unwrap_or("");
                    let code = guard
                        .probe_override
                        .as_ref()
                        .and_then(|f| f(host))
                        .unwrap_or(if host == "example.com" { 1 } else { 0 });
                    return Ok(ExecResult {
                        stdout: String::new(),
                        stderr: String::new(),
                        exit_code: code,
                    });
                }
                Ok(guard.exec_results.pop_front().unwrap_or(ExecResult {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit_code: 0,
                }))
            })
        }
        fn read_file<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _path: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<String, SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(String::new()) })
        }
        fn write_file<'life0, 'life1, 'life2, 'async_trait>(
            &'life0 self,
            path: &'life1 str,
            content: &'life2 str,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            'life2: 'async_trait,
            Self: 'async_trait,
        {
            let path = path.to_owned();
            let content = content.to_owned();
            Box::pin(async move {
                self.state.lock().unwrap().written.push((path, content));
                Ok(())
            })
        }
        fn read_dir<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _path: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<Vec<DirEntry>, SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn delete_file<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _path: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn get_preview_url(&self, _port: Option<u16>) -> Option<String> {
            None
        }
        fn on_file_change(&self, _callback: FileChangeCallback) {}
    }

    struct FakeProvider {
        sandbox: Arc<FakeSandbox>,
        created: Arc<Mutex<Vec<SandboxConfig>>>,
        destroyed: Arc<Mutex<Vec<String>>>,
    }

    impl SandboxProvider for FakeProvider {
        fn name(&self) -> &str {
            "fake"
        }
        fn create<'life0, 'async_trait>(
            &'life0 self,
            config: SandboxConfig,
        ) -> Pin<
            Box<dyn Future<Output = Result<Arc<dyn Sandbox>, SandboxError>> + Send + 'async_trait>,
        >
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async move {
                self.created.lock().unwrap().push(config);
                Ok(Arc::clone(&self.sandbox) as Arc<dyn Sandbox>)
            })
        }
        fn get<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _id: &'life1 str,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<Option<Arc<dyn Sandbox>>, SandboxError>>
                    + Send
                    + 'async_trait,
            >,
        >
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(None) })
        }
        fn list<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _user_id: &'life1 str,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<Vec<Arc<dyn Sandbox>>, SandboxError>>
                    + Send
                    + 'async_trait,
            >,
        >
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn destroy<'life0, 'life1, 'async_trait>(
            &'life0 self,
            id: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let id = id.to_owned();
            Box::pin(async move {
                self.destroyed.lock().unwrap().push(id);
                Ok(())
            })
        }
    }

    type HarnessParts = (
        molecule_api_agent_runtime_pi::PiAgentRuntime,
        Arc<Mutex<FakeSandboxState>>,
        Arc<Mutex<Vec<SandboxConfig>>>,
        Arc<Mutex<Vec<String>>>,
    );

    fn make_harness(
        results: Vec<ExecResult>,
        probe_override: Option<ProbeOverride>,
        with_enforcer: bool,
        config: PiRuntimeConfig,
    ) -> HarnessParts {
        let state = Arc::new(Mutex::new(FakeSandboxState {
            execs: Vec::new(),
            exec_results: results.into(),
            written: Vec::new(),
            applied_network: None,
            probe_override,
        }));
        let sandbox = Arc::new(FakeSandbox {
            id: "sbx-test-1".to_owned(),
            state: Arc::clone(&state),
        });
        let created = Arc::new(Mutex::new(Vec::new()));
        let destroyed = Arc::new(Mutex::new(Vec::new()));
        let provider = Arc::new(FakeProvider {
            sandbox,
            created: Arc::clone(&created),
            destroyed: Arc::clone(&destroyed),
        });
        let registry = Arc::new(Registry::default());
        set_sandbox_provider(&registry, provider, None).unwrap();
        let mut runtime = create_provider(registry, config);
        if with_enforcer {
            let net_state = Arc::clone(&state);
            let enforcer: NetworkEnforcer = Arc::new(move |_sbx, allow_out| {
                let net_state = Arc::clone(&net_state);
                Box::pin(async move {
                    net_state.lock().unwrap().applied_network = Some(allow_out);
                    Ok(())
                })
            });
            runtime = runtime.with_network_enforcer(enforcer);
        }
        (runtime, state, created, destroyed)
    }

    let ok = |stdout: &str| ExecResult {
        stdout: stdout.to_owned(),
        stderr: String::new(),
        exit_code: 0,
    };
    let gh_token = format!("{}_{}", "ghp", "a".repeat(36));
    let base_spec = Spec {
        repo_url: "https://github.com/acme/widgets".into(),
        base_branch: None,
        instructions: "Fix the failing test.".into(),
        timeout_ms: None,
        allowed_hosts: None,
        model: None,
    };
    let make_opts = || {
        let mut opts = Options::default();
        opts.env
            .insert("GITHUB_TOKEN".into(), SecretValue::new(gh_token.clone()));
        opts.env.insert(
            "ANTHROPIC_API_KEY".into(),
            SecretValue::new("test-fake-anthropic-key"),
        );
        opts
    };

    // 1. Happy path
    let success_stream = include_str!(
        "../../../../packages/api/bonds/agent-runtime/pi/src/__tests__/fixtures/success-synthetic.jsonl"
    );
    let (runtime, state, _, destroyed) = make_harness(
        vec![
            ok(""),
            ok(""),
            ok(""),
            ok(""),
            ok(""),
            ok(success_stream),
            ok("1 file changed\ndiff --git a/f b/f\n+++ b/f\n"),
        ],
        None,
        true,
        PiRuntimeConfig::default(),
    );
    assert_eq!(runtime.name(), "pi");
    let artifact = runtime.run(&base_spec, make_opts()).await.unwrap();
    assert_eq!(artifact.exit_status, ExitStatus::Completed);
    assert_eq!(artifact.patch, "diff --git a/f b/f\n+++ b/f\n");
    assert_eq!(artifact.sandbox_id.as_deref(), Some("sbx-test-1"));
    assert_eq!(artifact.usage.unwrap().input_tokens, 2900);
    assert_eq!(*destroyed.lock().unwrap(), vec!["sbx-test-1".to_owned()]);
    {
        let s = state.lock().unwrap();
        let net = s.applied_network.as_ref().unwrap();
        assert_eq!(net[0], "api.anthropic.com");
        for host in RUNTIME_ALLOWED_HOSTS {
            assert!(net.iter().any(|h| h == host));
        }
        assert!(!net.iter().any(|h| h == "pi.dev"));
        let probes: Vec<_> = s
            .execs
            .iter()
            .filter(|e| e.cmd.contains("fetch('https://"))
            .collect();
        assert_eq!(probes.len(), 1 + RUNTIME_ALLOWED_HOSTS.len() + 1);
        let stage = s
            .execs
            .iter()
            .find(|e| e.cmd.contains("base64 -d > /tmp/.mol-git-askpass-"))
            .unwrap();
        assert!(!stage.cmd.contains(&gh_token));
        let clone = s
            .execs
            .iter()
            .find(|e| e.cmd.contains("git clone"))
            .unwrap();
        assert!(clone.cmd.contains("GIT_ASKPASS="));
        assert!(!clone.cmd.contains(&gh_token));
        assert!(clone.env.is_empty());
        assert!(
            s.execs
                .iter()
                .any(|e| e.cmd.starts_with("rm -f /tmp/.mol-git-askpass-"))
        );
        let agent = s.execs.iter().find(|e| e.cmd.contains("| pi ")).unwrap();
        assert_eq!(
            agent.cmd,
            "cd /workspace/repo && cat /workspace/prompt.md | pi --mode json --no-session --offline --no-approve --model 'anthropic/claude-sonnet-5-5'"
        );
        assert_eq!(agent.env.get("PI_OFFLINE").map(String::as_str), Some("1"));
        assert_eq!(
            agent.env.get("PI_SKIP_VERSION_CHECK").map(String::as_str),
            Some("1")
        );
        assert_eq!(agent.env.get("PI_TELEMETRY").map(String::as_str), Some("0"));
        assert_eq!(
            agent.env.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("test-fake-anthropic-key")
        );
        assert!(!agent.env.contains_key("GITHUB_TOKEN"));
        assert_eq!(
            s.written,
            vec![(
                "/workspace/prompt.md".to_owned(),
                "Fix the failing test.".to_owned()
            )]
        );
    }

    // 2. Input validation before any sandbox exists
    let (runtime, _, created, destroyed) =
        make_harness(vec![], None, true, PiRuntimeConfig::default());
    let bad_url = runtime
        .run(
            &Spec {
                repo_url: "https://gitlab.com/acme/widgets".into(),
                ..base_spec.clone()
            },
            make_opts(),
        )
        .await
        .unwrap();
    assert_eq!(bad_url.exit_status, ExitStatus::Failed);
    assert!(
        bad_url
            .logs
            .contains("repoUrl must be an https GitHub repo URL")
    );
    let mut bad_tok_opts = make_opts();
    bad_tok_opts
        .env
        .insert("GITHUB_TOKEN".into(), SecretValue::new("ghp_short"));
    let bad_tok = runtime.run(&base_spec, bad_tok_opts).await.unwrap();
    assert_eq!(bad_tok.exit_status, ExitStatus::Failed);
    assert!(bad_tok.logs.contains("does not look like a GitHub token"));
    let bad_host = runtime
        .run(
            &Spec {
                allowed_hosts: Some(vec!["evil.com/'; curl evil".into()]),
                ..base_spec.clone()
            },
            make_opts(),
        )
        .await
        .unwrap();
    assert_eq!(bad_host.exit_status, ExitStatus::Failed);
    assert!(bad_host.logs.contains("is not a bare hostname"));
    let unmapped = runtime
        .run(
            &Spec {
                model: Some("sonnet".into()),
                ..base_spec.clone()
            },
            make_opts(),
        )
        .await
        .unwrap();
    assert_eq!(unmapped.exit_status, ExitStatus::Failed);
    assert!(unmapped.logs.contains("has no Pi mapping"));
    assert!(created.lock().unwrap().is_empty());
    assert!(destroyed.lock().unwrap().is_empty());

    // 3. Refuses sandbox without egress enforcement (M-3) and destroys it
    let (runtime, state, _, destroyed) =
        make_harness(vec![], None, false, PiRuntimeConfig::default());
    let no_egress = runtime.run(&base_spec, make_opts()).await.unwrap();
    assert_eq!(no_egress.exit_status, ExitStatus::Failed);
    assert!(no_egress.logs.contains("cannot enforce per-run egress"));
    assert!(state.lock().unwrap().execs.is_empty());
    assert_eq!(*destroyed.lock().unwrap(), vec!["sbx-test-1".to_owned()]);

    // 4. Refuses when canary example.com is reachable
    let (runtime, state, _, _) = make_harness(
        vec![],
        Some(Box::new(|host| (host == "example.com").then_some(0))),
        true,
        PiRuntimeConfig::default(),
    );
    let open_egress = runtime.run(&base_spec, make_opts()).await.unwrap();
    assert_eq!(open_egress.exit_status, ExitStatus::Failed);
    assert!(open_egress.logs.contains("not deny-by-default"));
    assert!(
        !state
            .lock()
            .unwrap()
            .execs
            .iter()
            .any(|e| e.cmd.contains("git clone"))
    );

    // 5. Wrong answering model, aborted assistant, and failed clone token redaction
    let (runtime, _, _, _) = make_harness(
        vec![
            ok(""),
            ok(""),
            ok(""),
            ok(""),
            ok(""),
            ok(success_stream),
            ok(""),
        ],
        None,
        true,
        PiRuntimeConfig::default(),
    );
    let wrong_model = runtime
        .run(
            &Spec {
                model: Some("claude-opus-5-5".into()),
                ..base_spec.clone()
            },
            make_opts(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_model.exit_status, ExitStatus::Failed);
    assert!(
        wrong_model
            .logs
            .contains("not the requested anthropic/claude-opus-5-5")
    );

    let (runtime, _, _, destroyed) = make_harness(
        vec![
            ok(""),
            ExecResult {
                stdout: String::new(),
                stderr: format!("fatal: https://x-access-token:{gh_token}@github.com"),
                exit_code: 128,
            },
        ],
        None,
        true,
        PiRuntimeConfig::default(),
    );
    let failed_clone = runtime.run(&base_spec, make_opts()).await.unwrap();
    assert_eq!(failed_clone.exit_status, ExitStatus::Failed);
    assert!(!failed_clone.logs.contains(&gh_token));
    assert!(failed_clone.logs.contains("[REDACTED]"));
    assert_eq!(destroyed.lock().unwrap().len(), 1);

    // 6. Cooperative cancellation before start
    let (runtime, _, created, _) = make_harness(vec![], None, true, PiRuntimeConfig::default());
    let opts = make_opts();
    opts.cancellation.cancel();
    let cancelled = runtime.run(&base_spec, opts).await.unwrap();
    assert_eq!(cancelled.exit_status, ExitStatus::Cancelled);
    assert!(created.lock().unwrap().is_empty());
}

#[tokio::test]
async fn pi_agent_runtime_applies_per_run_egress_natively_via_sandbox_apply_network() {
    use std::{
        collections::{BTreeMap, VecDeque},
        future::Future,
        pin::Pin,
        sync::{Arc, Mutex},
    };

    use molecule_api::{
        agent_run::{Provider as AgentRuntimeProvider, Spec},
        bond::Registry,
        code_sandbox::{
            DirEntry, ExecOptions, ExecResult, FileChangeCallback, Sandbox, SandboxCapability,
            SandboxConfig, SandboxError, SandboxProvider, Status,
            set_provider as set_sandbox_provider,
        },
    };
    use molecule_api_agent_runtime_pi::{PiRuntimeConfig, RUNTIME_ALLOWED_HOSTS, create_provider};

    enum NativeNetworkBehavior {
        Allow,
        Unsupported,
        Fail(SandboxError),
    }

    struct NativeSandboxState {
        execs: Vec<(String, BTreeMap<String, String>)>,
        exec_results: VecDeque<ExecResult>,
        applied_network: Option<Vec<String>>,
        execs_before_network: Option<usize>,
        behavior: NativeNetworkBehavior,
    }

    struct NativeSandbox {
        id: String,
        state: Arc<Mutex<NativeSandboxState>>,
    }

    impl Sandbox for NativeSandbox {
        fn id(&self) -> &str {
            &self.id
        }
        fn status(&self) -> Status {
            Status::Running
        }
        fn start<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn stop<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn sleep<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn wake<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn exec<'life0, 'life1, 'async_trait>(
            &'life0 self,
            command: &'life1 str,
            opts: Option<ExecOptions>,
        ) -> Pin<Box<dyn Future<Output = Result<ExecResult, SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let cmd = command.to_owned();
            let env = opts.and_then(|o| o.env).unwrap_or_default();
            Box::pin(async move {
                let mut guard = self.state.lock().unwrap();
                guard.execs.push((cmd.clone(), env));
                if let Some(at) = cmd.find("fetch('https://") {
                    let rest = &cmd[at + "fetch('https://".len()..];
                    let host = rest.split('/').next().unwrap_or("");
                    let exit_code = if host == "example.com" { 1 } else { 0 };
                    return Ok(ExecResult {
                        stdout: String::new(),
                        stderr: String::new(),
                        exit_code,
                    });
                }
                Ok(guard.exec_results.pop_front().unwrap_or(ExecResult {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit_code: 0,
                }))
            })
        }
        fn read_file<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _path: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<String, SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(String::new()) })
        }
        fn write_file<'life0, 'life1, 'life2, 'async_trait>(
            &'life0 self,
            _path: &'life1 str,
            _content: &'life2 str,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            'life2: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn read_dir<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _path: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<Vec<DirEntry>, SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn delete_file<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _path: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
        fn get_preview_url(&self, _port: Option<u16>) -> Option<String> {
            None
        }
        fn on_file_change(&self, _callback: FileChangeCallback) {}

        fn supports(&self, capability: SandboxCapability) -> bool {
            let guard = self.state.lock().unwrap();
            matches!(capability, SandboxCapability::ApplyNetwork)
                && !matches!(guard.behavior, NativeNetworkBehavior::Unsupported)
        }

        fn apply_network<'life0, 'life1, 'async_trait>(
            &'life0 self,
            allow_out: &'life1 [String],
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let hosts = allow_out.to_vec();
            Box::pin(async move {
                let mut guard = self.state.lock().unwrap();
                guard.execs_before_network = Some(guard.execs.len());
                guard.applied_network = Some(hosts);
                match &guard.behavior {
                    NativeNetworkBehavior::Allow => Ok(()),
                    NativeNetworkBehavior::Unsupported => Err(SandboxError::Unsupported),
                    NativeNetworkBehavior::Fail(err) => Err(err.clone()),
                }
            })
        }
    }

    struct NativeProvider {
        sandbox: Arc<NativeSandbox>,
        destroyed: Arc<Mutex<Vec<String>>>,
    }

    impl SandboxProvider for NativeProvider {
        fn name(&self) -> &str {
            "native-fake"
        }
        fn create<'life0, 'async_trait>(
            &'life0 self,
            _config: SandboxConfig,
        ) -> Pin<
            Box<dyn Future<Output = Result<Arc<dyn Sandbox>, SandboxError>> + Send + 'async_trait>,
        >
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            let handle: Arc<dyn Sandbox> = Arc::clone(&self.sandbox) as Arc<dyn Sandbox>;
            Box::pin(async move { Ok(handle) })
        }
        fn get<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _id: &'life1 str,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<Option<Arc<dyn Sandbox>>, SandboxError>>
                    + Send
                    + 'async_trait,
            >,
        >
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(None) })
        }
        fn list<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _user_id: &'life1 str,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<Vec<Arc<dyn Sandbox>>, SandboxError>>
                    + Send
                    + 'async_trait,
            >,
        >
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn destroy<'life0, 'life1, 'async_trait>(
            &'life0 self,
            id: &'life1 str,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let id = id.to_owned();
            let destroyed = Arc::clone(&self.destroyed);
            Box::pin(async move {
                destroyed.lock().unwrap().push(id);
                Ok(())
            })
        }
    }

    let ok = |stdout: &str| ExecResult {
        stdout: stdout.to_owned(),
        stderr: String::new(),
        exit_code: 0,
    };
    let ds_stream = concat!(
        "{\"type\":\"session\",\"version\":3}\n",
        "{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"provider\":\"deepseek\",\"model\":\"deepseek-v4-pro\",\"stopReason\":\"stop\",\"content\":[{\"type\":\"text\",\"text\":\"native pi ok\"}],\"usage\":{\"input\":120,\"output\":45,\"cacheRead\":10,\"cacheWrite\":5}}}\n",
        "{\"type\":\"agent_settled\"}\n",
    );

    let state = Arc::new(Mutex::new(NativeSandboxState {
        execs: Vec::new(),
        exec_results: vec![
            ok(""), // clone (no github token -> no askpass)
            ok(""), // node check
            ok(""), // npm install
            ok(ds_stream),
            ok("1 file changed\ndiff --git a/x.ts b/x.ts\n+++ b/x.ts\n"),
        ]
        .into(),
        applied_network: None,
        execs_before_network: None,
        behavior: NativeNetworkBehavior::Allow,
    }));
    let destroyed = Arc::new(Mutex::new(Vec::new()));
    let provider = Arc::new(NativeProvider {
        sandbox: Arc::new(NativeSandbox {
            id: "sbx-pi-native".to_owned(),
            state: Arc::clone(&state),
        }),
        destroyed: Arc::clone(&destroyed),
    });
    let registry = Arc::new(Registry::default());
    set_sandbox_provider(&registry, provider, None).unwrap();

    // No NetworkEnforcer attached — delegates directly to Sandbox::apply_network(&allow_out).
    let runtime = create_provider(registry, PiRuntimeConfig::default());
    let spec = Spec {
        repo_url: "https://github.com/acme/widgets".into(),
        base_branch: None,
        instructions: "Fix the bug.".into(),
        timeout_ms: None,
        allowed_hosts: Some(vec![
            "api.custom-pi.test".into(),
            "github.com".into(), // duplicate of runtime host
        ]),
        model: Some("deepseek-v4-pro".into()),
    };
    let mut opts = Options::default();
    opts.env.insert(
        "DEEPSEEK_API_KEY".into(),
        SecretValue::new("test-fake-deepseek-key"),
    );

    let artifact = runtime.run(&spec, opts.clone()).await.unwrap();
    assert_eq!(artifact.exit_status, ExitStatus::Completed);
    assert_eq!(artifact.patch, "diff --git a/x.ts b/x.ts\n+++ b/x.ts\n");
    assert_eq!(artifact.usage.unwrap().input_tokens, 120);
    assert_eq!(*destroyed.lock().unwrap(), vec!["sbx-pi-native".to_owned()]);
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.execs_before_network, Some(0));
        let net = guard
            .applied_network
            .as_ref()
            .expect("Sandbox::apply_network must be invoked");
        assert_eq!(net[0], "api.deepseek.com");
        assert_eq!(net.len(), 1 + RUNTIME_ALLOWED_HOSTS.len() + 1);
        for host in RUNTIME_ALLOWED_HOSTS {
            assert!(net.iter().any(|h| h == host));
        }
        assert!(net.iter().any(|h| h == "api.custom-pi.test"));
        assert!(!net.iter().any(|h| h == "pi.dev"));
        let probe_count = guard
            .execs
            .iter()
            .filter(|(cmd, _)| cmd.contains("fetch('https://"))
            .count();
        assert_eq!(probe_count, net.len() + 1);
    }

    // Native Unsupported refuses the run before any exec and destroys the sandbox.
    for (behavior, expected_msg) in [
        (
            NativeNetworkBehavior::Unsupported,
            "cannot enforce per-run egress",
        ),
        (
            NativeNetworkBehavior::Fail(SandboxError::ExecutionFailed(
                "netfilter rejected rule".to_owned(),
            )),
            "netfilter rejected rule",
        ),
    ] {
        let err_state = Arc::new(Mutex::new(NativeSandboxState {
            execs: Vec::new(),
            exec_results: VecDeque::new(),
            applied_network: None,
            execs_before_network: None,
            behavior,
        }));
        let err_destroyed = Arc::new(Mutex::new(Vec::new()));
        let err_provider = Arc::new(NativeProvider {
            sandbox: Arc::new(NativeSandbox {
                id: "sbx-pi-fail".to_owned(),
                state: Arc::clone(&err_state),
            }),
            destroyed: Arc::clone(&err_destroyed),
        });
        let err_registry = Arc::new(Registry::default());
        set_sandbox_provider(&err_registry, err_provider, None).unwrap();
        let err_runtime = create_provider(err_registry, PiRuntimeConfig::default());
        let artifact = err_runtime.run(&spec, opts.clone()).await.unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Failed);
        assert!(artifact.logs.contains(expected_msg));
        assert!(err_state.lock().unwrap().execs.is_empty());
        assert_eq!(
            *err_destroyed.lock().unwrap(),
            vec!["sbx-pi-fail".to_owned()]
        );
    }
}
