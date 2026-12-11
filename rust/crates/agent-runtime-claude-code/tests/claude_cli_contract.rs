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

mod runtime_contract {
    use std::{
        collections::{BTreeMap, VecDeque},
        future::Future,
        pin::Pin,
        sync::{Arc, Mutex},
    };

    use molecule_api::{
        agent_run::{ExitStatus, Options, Provider, Spec},
        bond::Registry,
        code_sandbox::{
            self, DirEntry, ExecOptions, ExecResult, FileChangeCallback, Sandbox,
            SandboxCapability, SandboxConfig, SandboxError, SandboxProvider, Status,
        },
        secrets::SecretValue,
    };
    use molecule_api_agent_runtime_claude_code::{
        ClaudeCodeAgentRuntime, ClaudeCodeRuntimeConfig, NetworkPolicyApplier,
        RUNTIME_ALLOWED_HOSTS, create_provider,
    };

    fn fake_gh_token() -> String {
        format!("{}_{}", "ghp", "a".repeat(36))
    }

    const FAKE_ANTHROPIC_KEY: &str = "test-fake-anthropic-key";

    #[derive(Clone, Debug)]
    struct RecordedExec {
        cmd: String,
        env: BTreeMap<String, String>,
    }

    type ProbeFn = Arc<dyn Fn(&str) -> Option<i32> + Send + Sync>;

    enum NativeNetworkMode {
        Unsupported,
        Allow,
        Fail(SandboxError),
    }

    struct FakeSandbox {
        id: String,
        execs: Mutex<Vec<RecordedExec>>,
        results: Mutex<VecDeque<Result<ExecResult, SandboxError>>>,
        written_files: Mutex<BTreeMap<String, String>>,
        probe_exit: Option<ProbeFn>,
        network_mode: NativeNetworkMode,
        applied_network: Mutex<Option<Vec<String>>>,
        execs_before_network: Mutex<Option<usize>>,
    }

    impl FakeSandbox {
        fn new(
            results: Vec<Result<ExecResult, SandboxError>>,
            probe_exit: Option<ProbeFn>,
        ) -> Self {
            Self::with_network_mode(results, probe_exit, NativeNetworkMode::Unsupported)
        }

        fn with_network_mode(
            results: Vec<Result<ExecResult, SandboxError>>,
            probe_exit: Option<ProbeFn>,
            network_mode: NativeNetworkMode,
        ) -> Self {
            Self {
                id: "sbx-test-1".to_owned(),
                execs: Mutex::new(Vec::new()),
                results: Mutex::new(results.into_iter().collect()),
                written_files: Mutex::new(BTreeMap::new()),
                probe_exit,
                network_mode,
                applied_network: Mutex::new(None),
                execs_before_network: Mutex::new(None),
            }
        }

        fn execs(&self) -> Vec<RecordedExec> {
            self.execs.lock().unwrap().clone()
        }

        fn probe_execs(&self) -> Vec<RecordedExec> {
            self.execs()
                .into_iter()
                .filter(|entry| entry.cmd.contains("fetch('https://"))
                .collect()
        }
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
            let env = opts.and_then(|o| o.env).unwrap_or_default();
            self.execs.lock().unwrap().push(RecordedExec {
                cmd: command.to_owned(),
                env,
            });
            if let Some(after) = command.split("fetch('https://").nth(1) {
                if let Some(host) = after.split('/').next() {
                    let custom = self.probe_exit.as_ref().and_then(|f| f(host));
                    let exit_code = custom.unwrap_or(if host == "example.com" { 1 } else { 0 });
                    return Box::pin(async move {
                        Ok(ExecResult {
                            exit_code,
                            stdout: String::new(),
                            stderr: String::new(),
                        })
                    });
                }
            }
            let next = self.results.lock().unwrap().pop_front().unwrap_or_else(|| {
                Ok(ExecResult {
                    exit_code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                })
            });
            Box::pin(async move { next })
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
            self.written_files
                .lock()
                .unwrap()
                .insert(path.to_owned(), content.to_owned());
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
            matches!(capability, SandboxCapability::ApplyNetwork)
                && !matches!(self.network_mode, NativeNetworkMode::Unsupported)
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
            *self.execs_before_network.lock().unwrap() = Some(self.execs.lock().unwrap().len());
            *self.applied_network.lock().unwrap() = Some(allow_out.to_vec());
            let result = match &self.network_mode {
                NativeNetworkMode::Unsupported => Err(SandboxError::Unsupported),
                NativeNetworkMode::Allow => Ok(()),
                NativeNetworkMode::Fail(err) => Err(err.clone()),
            };
            Box::pin(async move { result })
        }
    }

    struct FakeSandboxProvider {
        handle: Arc<FakeSandbox>,
        created: Mutex<Vec<SandboxConfig>>,
        destroyed: Mutex<Vec<String>>,
    }

    impl FakeSandboxProvider {
        fn new(handle: Arc<FakeSandbox>) -> Self {
            Self {
                handle,
                created: Mutex::new(Vec::new()),
                destroyed: Mutex::new(Vec::new()),
            }
        }
    }

    impl SandboxProvider for FakeSandboxProvider {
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
            self.created.lock().unwrap().push(config);
            let handle: Arc<dyn Sandbox> = self.handle.clone();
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
            self.destroyed.lock().unwrap().push(id.to_owned());
            Box::pin(async { Ok(()) })
        }
    }

    struct RecordingNetworkPolicy {
        applied: Mutex<Option<Vec<String>>>,
    }

    impl RecordingNetworkPolicy {
        fn new() -> Self {
            Self {
                applied: Mutex::new(None),
            }
        }
    }

    impl NetworkPolicyApplier for RecordingNetworkPolicy {
        fn apply_network<'a>(
            &'a self,
            _sandbox_id: &'a str,
            allow_out: &'a [String],
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'a>> {
            *self.applied.lock().unwrap() = Some(allow_out.to_vec());
            Box::pin(async { Ok(()) })
        }
    }

    fn base_spec() -> Spec {
        Spec {
            repo_url: "https://github.com/acme/widgets".to_owned(),
            base_branch: None,
            instructions: "Fix the failing test.".to_owned(),
            timeout_ms: None,
            allowed_hosts: None,
            model: None,
        }
    }

    fn ok_exec(stdout: &str) -> Result<ExecResult, SandboxError> {
        Ok(ExecResult {
            exit_code: 0,
            stdout: stdout.to_owned(),
            stderr: String::new(),
        })
    }

    #[tokio::test]
    async fn runtime_executes_isolated_lifecycle_with_askpass_egress_and_whitelisted_env() {
        let gh = fake_gh_token();
        let handle = Arc::new(FakeSandbox::new(
            vec![
                ok_exec(""), // askpass stage
                ok_exec(""), // clone
                ok_exec(""), // askpass cleanup
                ok_exec(""), // npm install
                ok_exec(r#"{"result":"done","usage":{"input_tokens":10,"output_tokens":5}}"#), // claude -p
                ok_exec(" f | 1 +\ndiff --git a/f b/f\n+++ b/f"), // git diff
            ],
            None,
        ));
        let provider = Arc::new(FakeSandboxProvider::new(handle.clone()));
        let registry = Arc::new(Registry::default());
        code_sandbox::set_provider(&registry, provider.clone(), None).unwrap();
        let policy = Arc::new(RecordingNetworkPolicy::new());
        let runtime = ClaudeCodeAgentRuntime::with_network_policy(
            registry,
            ClaudeCodeRuntimeConfig::default(),
            policy.clone(),
        );
        assert_eq!(runtime.name(), "claude-code");

        let mut options = Options::default();
        options
            .env
            .insert("GITHUB_TOKEN".into(), SecretValue::new(gh.clone()));
        options.env.insert(
            "ANTHROPIC_API_KEY".into(),
            SecretValue::new(FAKE_ANTHROPIC_KEY),
        );
        options.env.insert(
            "ANTHROPIC_BASE_URL".into(),
            SecretValue::new("https://broker.example/mcp"),
        );
        options.env.insert(
            "ANTHROPIC_AUTH_TOKEN".into(),
            SecretValue::new("test-fake-broker-token"),
        );
        options.env.insert(
            "ARBITRARY_KEY".into(),
            SecretValue::new("must-not-passthrough"),
        );

        let artifact = runtime.run(&base_spec(), options).await.unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Completed);
        assert_eq!(artifact.patch, "diff --git a/f b/f\n+++ b/f\n");
        assert_eq!(artifact.sandbox_id.as_deref(), Some("sbx-test-1"));
        assert_eq!(artifact.usage.unwrap().input_tokens, 10);
        assert_eq!(
            provider.destroyed.lock().unwrap().as_slice(),
            ["sbx-test-1"]
        );

        let applied = policy.applied.lock().unwrap().clone().unwrap();
        for host in RUNTIME_ALLOWED_HOSTS {
            assert!(applied.contains(&host.to_owned()));
        }
        assert_eq!(handle.probe_execs().len(), RUNTIME_ALLOWED_HOSTS.len() + 1);
        assert!(
            handle
                .probe_execs()
                .iter()
                .any(|e| e.cmd.contains("example.com"))
        );

        let execs = handle.execs();
        let stage = execs
            .iter()
            .find(|e| e.cmd.contains("base64 -d > /tmp/.mol-git-askpass-"))
            .unwrap();
        assert!(!stage.cmd.contains(&gh));
        let clone = execs.iter().find(|e| e.cmd.contains("git clone")).unwrap();
        assert!(clone.cmd.contains("GIT_ASKPASS="));
        assert!(clone.cmd.contains("GIT_TERMINAL_PROMPT=0"));
        assert!(clone.cmd.contains("'https://github.com/acme/widgets'"));
        assert!(!clone.cmd.contains(&gh));
        assert!(clone.env.is_empty());
        assert!(
            execs
                .iter()
                .any(|e| e.cmd.starts_with("rm -f /tmp/.mol-git-askpass-"))
        );

        let install = execs
            .iter()
            .find(|e| e.cmd.contains("npm install -g"))
            .unwrap();
        assert_eq!(
            install.cmd,
            "npm install -g '@anthropic-ai/claude-code@2.1.289'"
        );

        let agent = execs.iter().find(|e| e.cmd.contains("claude -p")).unwrap();
        assert!(agent.cmd.contains("--model 'claude-sonnet-5-5'"));
        assert!(agent.cmd.contains("cat /workspace/prompt.md"));
        assert!(!agent.cmd.contains("Fix the failing test"));
        assert_eq!(
            agent.env.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some(FAKE_ANTHROPIC_KEY)
        );
        assert_eq!(
            agent.env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://broker.example/mcp")
        );
        assert_eq!(
            agent.env.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str),
            Some("test-fake-broker-token")
        );
        assert!(!agent.env.contains_key("ARBITRARY_KEY"));
        assert_eq!(
            handle
                .written_files
                .lock()
                .unwrap()
                .get("/workspace/prompt.md")
                .map(String::as_str),
            Some("Fix the failing test.")
        );
    }

    #[tokio::test]
    async fn runtime_validates_inputs_and_refuses_egress_violations_before_credentials() {
        let gh = fake_gh_token();
        let handle = Arc::new(FakeSandbox::new(vec![], None));
        let provider = Arc::new(FakeSandboxProvider::new(handle.clone()));
        let registry = Arc::new(Registry::default());
        code_sandbox::set_provider(&registry, provider.clone(), None).unwrap();
        let runtime = ClaudeCodeAgentRuntime::with_network_policy(
            registry.clone(),
            ClaudeCodeRuntimeConfig::default(),
            Arc::new(RecordingNetworkPolicy::new()),
        );

        for bad_url in [
            "http://github.com/acme/widgets",
            "https://gitlab.com/acme/widgets",
            "https://github.com/acme/widgets/extra/deep",
            "https://github.com/acme/widgets?token=x; curl evil",
            "https://github.com/acme/widgets'; touch /tmp/pwned",
            "https://github.com/../acme/widgets",
        ] {
            let mut spec = base_spec();
            spec.repo_url = bad_url.to_owned();
            let mut options = Options::default();
            options
                .env
                .insert("GITHUB_TOKEN".into(), SecretValue::new(gh.clone()));
            let artifact = runtime.run(&spec, options).await.unwrap();
            assert_eq!(artifact.exit_status, ExitStatus::Failed);
            assert!(
                artifact
                    .logs
                    .contains("repoUrl must be an https GitHub repo URL")
            );
        }
        assert!(provider.created.lock().unwrap().is_empty());

        for bad_token in [
            "short",
            "test-fake-gh-token-value",
            "x; curl evil",
            "ghp_short",
        ] {
            let mut options = Options::default();
            options
                .env
                .insert("GITHUB_TOKEN".into(), SecretValue::new(bad_token));
            let artifact = runtime.run(&base_spec(), options).await.unwrap();
            assert_eq!(artifact.exit_status, ExitStatus::Failed);
            assert!(artifact.logs.contains("does not look like a GitHub token"));
        }

        for bad_host in [
            "evil.com/'; curl evil",
            "sub..host",
            "host with spaces",
            "host'); touch /tmp/pwned",
        ] {
            let mut spec = base_spec();
            spec.allowed_hosts = Some(vec![bad_host.to_owned()]);
            let artifact = runtime.run(&spec, Options::default()).await.unwrap();
            assert_eq!(artifact.exit_status, ExitStatus::Failed);
            assert!(artifact.logs.contains("is not a bare hostname"));
        }
        assert!(handle.execs().is_empty());

        // Without network policy applier, M-3 refuses the run and destroys the sandbox.
        let unguarded = create_provider(registry.clone(), ClaudeCodeRuntimeConfig::default());
        let artifact = unguarded
            .run(&base_spec(), Options::default())
            .await
            .unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Failed);
        assert!(artifact.logs.contains("cannot enforce per-run egress"));
        assert_eq!(provider.destroyed.lock().unwrap().len(), 1);
        assert!(handle.execs().is_empty());

        // Canary reachable -> refuse before credentials.
        let leaky_handle = Arc::new(FakeSandbox::new(
            vec![],
            Some(Arc::new(|host| (host == "example.com").then_some(0))),
        ));
        let leaky_reg = Arc::new(Registry::default());
        code_sandbox::set_provider(
            &leaky_reg,
            Arc::new(FakeSandboxProvider::new(leaky_handle.clone())),
            None,
        )
        .unwrap();
        let leaky_rt = ClaudeCodeAgentRuntime::with_network_policy(
            leaky_reg,
            ClaudeCodeRuntimeConfig::default(),
            Arc::new(RecordingNetworkPolicy::new()),
        );
        let artifact = leaky_rt
            .run(&base_spec(), Options::default())
            .await
            .unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Failed);
        assert!(artifact.logs.contains("not deny-by-default"));
        assert!(
            !leaky_handle
                .execs()
                .iter()
                .any(|e| e.cmd.contains("git clone"))
        );

        // Second caller allowedHost unreachable -> refuse.
        let blocked_handle = Arc::new(FakeSandbox::new(
            vec![],
            Some(Arc::new(|host| {
                (host == "cdn.example-app.com").then_some(1)
            })),
        ));
        let blocked_reg = Arc::new(Registry::default());
        code_sandbox::set_provider(
            &blocked_reg,
            Arc::new(FakeSandboxProvider::new(blocked_handle.clone())),
            None,
        )
        .unwrap();
        let blocked_rt = ClaudeCodeAgentRuntime::with_network_policy(
            blocked_reg,
            ClaudeCodeRuntimeConfig::default(),
            Arc::new(RecordingNetworkPolicy::new()),
        );
        let mut spec = base_spec();
        spec.allowed_hosts = Some(vec![
            "api.example-app.com".into(),
            "cdn.example-app.com".into(),
        ]);
        let artifact = blocked_rt.run(&spec, Options::default()).await.unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Failed);
        assert!(artifact.logs.contains("cdn.example-app.com"));
        assert!(artifact.logs.contains("was not reachable"));
        assert_eq!(
            blocked_handle.probe_execs().len(),
            RUNTIME_ALLOWED_HOSTS.len() + 3
        );
    }

    #[tokio::test]
    async fn runtime_destroys_on_failure_redacts_secrets_and_handles_cancel_and_timeout() {
        let gh = fake_gh_token();
        let fail_handle = Arc::new(FakeSandbox::new(
            vec![
                ok_exec(""), // askpass stage
                Ok(ExecResult {
                    exit_code: 128,
                    stdout: String::new(),
                    stderr: format!(
                        "fatal: could not read Username for https://x-access-token:{gh}@github.com"
                    ),
                }),
            ],
            None,
        ));
        let provider = Arc::new(FakeSandboxProvider::new(fail_handle.clone()));
        let registry = Arc::new(Registry::default());
        code_sandbox::set_provider(&registry, provider.clone(), None).unwrap();
        let runtime = ClaudeCodeAgentRuntime::with_network_policy(
            registry.clone(),
            ClaudeCodeRuntimeConfig::default(),
            Arc::new(RecordingNetworkPolicy::new()),
        );

        let mut options = Options::default();
        options
            .env
            .insert("GITHUB_TOKEN".into(), SecretValue::new(gh.clone()));
        let artifact = runtime.run(&base_spec(), options).await.unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Failed);
        assert!(!artifact.logs.contains(&gh));
        assert!(artifact.logs.contains("[REDACTED]"));
        assert_eq!(provider.destroyed.lock().unwrap().len(), 1);

        // Pre-cancelled signal aborts before creating a sandbox.
        let cancelled = Options::default();
        cancelled.cancellation.cancel();
        let artifact = runtime.run(&base_spec(), cancelled).await.unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Cancelled);
        assert!(artifact.sandbox_id.is_none());
        assert_eq!(provider.destroyed.lock().unwrap().len(), 1);

        // Timeout maps SandboxError::Timeout to ExitStatus::Timeout and destroys sandbox.
        let timeout_handle = Arc::new(FakeSandbox::new(
            vec![
                ok_exec(""), // clone
                ok_exec(""), // install
                Err(SandboxError::Timeout),
            ],
            None,
        ));
        let timeout_provider = Arc::new(FakeSandboxProvider::new(timeout_handle));
        let timeout_reg = Arc::new(Registry::default());
        code_sandbox::set_provider(&timeout_reg, timeout_provider.clone(), None).unwrap();
        let timeout_rt = ClaudeCodeAgentRuntime::with_network_policy(
            timeout_reg,
            ClaudeCodeRuntimeConfig::default(),
            Arc::new(RecordingNetworkPolicy::new()),
        );
        let artifact = timeout_rt
            .run(&base_spec(), Options::default())
            .await
            .unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Timeout);
        assert_eq!(timeout_provider.destroyed.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn runtime_applies_per_run_egress_natively_via_sandbox_apply_network() {
        let gh = fake_gh_token();
        let handle = Arc::new(FakeSandbox::with_network_mode(
            vec![
                ok_exec(""), // askpass stage
                ok_exec(""), // clone
                ok_exec(""), // askpass cleanup
                ok_exec(""), // npm install
                ok_exec(r#"{"result":"native-ok","usage":{"input_tokens":14,"output_tokens":6}}"#),
                ok_exec("1 file changed\ndiff --git a/a.rs b/a.rs\n+++ b/a.rs"),
            ],
            None,
            NativeNetworkMode::Allow,
        ));
        let provider = Arc::new(FakeSandboxProvider::new(handle.clone()));
        let registry = Arc::new(Registry::default());
        code_sandbox::set_provider(&registry, provider.clone(), None).unwrap();

        // Standard create_provider without any NetworkPolicyApplier delegates directly to Sandbox::apply_network.
        let runtime = create_provider(registry, ClaudeCodeRuntimeConfig::default());
        let mut spec = base_spec();
        spec.allowed_hosts = Some(vec![
            "api.custom-app.test".to_owned(),
            "github.com".to_owned(), // duplicate of runtime host must be deduplicated
        ]);
        let mut options = Options::default();
        options
            .env
            .insert("GITHUB_TOKEN".into(), SecretValue::new(gh));
        options.env.insert(
            "ANTHROPIC_API_KEY".into(),
            SecretValue::new(FAKE_ANTHROPIC_KEY),
        );

        let artifact = runtime.run(&spec, options).await.unwrap();
        assert_eq!(artifact.exit_status, ExitStatus::Completed);
        assert_eq!(artifact.patch, "diff --git a/a.rs b/a.rs\n+++ b/a.rs\n");
        assert_eq!(artifact.usage.unwrap().input_tokens, 14);
        assert_eq!(
            provider.destroyed.lock().unwrap().as_slice(),
            ["sbx-test-1"]
        );

        // Native Sandbox::apply_network ran BEFORE any exec (including probes and credentials).
        assert_eq!(*handle.execs_before_network.lock().unwrap(), Some(0));
        let applied = handle
            .applied_network
            .lock()
            .unwrap()
            .clone()
            .expect("Sandbox::apply_network must be invoked");
        assert_eq!(applied.len(), RUNTIME_ALLOWED_HOSTS.len() + 1);
        for host in RUNTIME_ALLOWED_HOSTS {
            assert!(applied.contains(&host.to_owned()));
        }
        assert!(applied.contains(&"api.custom-app.test".to_owned()));
        assert_eq!(
            handle.probe_execs().len(),
            RUNTIME_ALLOWED_HOSTS.len() + 1 + 1
        );

        // A sandbox whose apply_network fails (non-Unsupported) refuses the run before any exec and destroys it.
        let err_handle = Arc::new(FakeSandbox::with_network_mode(
            vec![],
            None,
            NativeNetworkMode::Fail(SandboxError::ExecutionFailed(
                "firewall daemon unreachable".to_owned(),
            )),
        ));
        let err_provider = Arc::new(FakeSandboxProvider::new(err_handle.clone()));
        let err_registry = Arc::new(Registry::default());
        code_sandbox::set_provider(&err_registry, err_provider.clone(), None).unwrap();
        let err_runtime = create_provider(err_registry, ClaudeCodeRuntimeConfig::default());
        let failed = err_runtime
            .run(&base_spec(), Options::default())
            .await
            .unwrap();
        assert_eq!(failed.exit_status, ExitStatus::Failed);
        assert!(failed.logs.contains("firewall daemon unreachable"));
        assert!(err_handle.execs().is_empty());
        assert_eq!(
            err_provider.destroyed.lock().unwrap().as_slice(),
            ["sbx-test-1"]
        );
    }
}
