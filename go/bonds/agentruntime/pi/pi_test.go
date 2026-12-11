package pi

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

type piStubSandbox struct {
	created   bool
	destroyed bool
	allowed   [][]string
	execs     []string
	agentCmd  string
	agentEnv  map[string]string
	cliStdout string
	patchOut  string
}

func (*piStubSandbox) Name() string { return "pi-stub-sandbox" }
func (s *piStubSandbox) Create(context.Context, codesandbox.Create) (codesandbox.Sandbox, error) {
	s.created = true
	return s, nil
}
func (s *piStubSandbox) Get(context.Context, string) (codesandbox.Sandbox, error) { return s, nil }
func (*piStubSandbox) Describe(context.Context, string) (codesandbox.Descriptor, error) {
	return codesandbox.Descriptor{}, nil
}
func (*piStubSandbox) List(context.Context, codesandbox.Query) ([]codesandbox.Descriptor, error) {
	return nil, nil
}
func (s *piStubSandbox) Destroy(context.Context, string) error {
	s.destroyed = true
	return nil
}
func (*piStubSandbox) ID() string                     { return "pi-sbx-1" }
func (*piStubSandbox) PreviewURL(int) (string, error) { return "", codesandbox.ErrUnsupported }
func (*piStubSandbox) Sleep(context.Context) error    { return codesandbox.ErrUnsupported }
func (*piStubSandbox) Wake(context.Context) error     { return codesandbox.ErrUnsupported }
func (*piStubSandbox) KeepAlive(context.Context, time.Duration) error {
	return codesandbox.ErrUnsupported
}
func (*piStubSandbox) ReadFile(context.Context, string) ([]byte, error) {
	return nil, codesandbox.ErrUnsupported
}
func (*piStubSandbox) WriteFile(context.Context, string, []byte) error { return nil }
func (*piStubSandbox) ReadDir(context.Context, string) ([]codesandbox.DirEntry, error) {
	return nil, codesandbox.ErrUnsupported
}
func (*piStubSandbox) DeleteFile(context.Context, string) error { return nil }
func (s *piStubSandbox) RestrictNetwork(_ context.Context, hosts []string) error {
	s.allowed = append(s.allowed, slices.Clone(hosts))
	return nil
}
func (*piStubSandbox) VerifyNetwork(context.Context, string) error { return nil }
func (s *piStubSandbox) Exec(_ context.Context, cmd string, opts codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	s.execs = append(s.execs, cmd)
	switch {
	case cmd == "mktemp -d /tmp/go-agent.XXXXXXXXXX":
		return codesandbox.ExecResult{Stdout: "/tmp/go-agent.pi00000001\n"}, nil
	case strings.Contains(cmd, "go-agent-instructions.md"):
		s.agentCmd = cmd
		s.agentEnv = opts.Environment
		return codesandbox.ExecResult{Stdout: s.cliStdout}, nil
	case strings.Contains(cmd, "git --no-pager diff"):
		return codesandbox.ExecResult{Stdout: s.patchOut}, nil
	default:
		return codesandbox.ExecResult{}, nil
	}
}

func TestPiModelResolutionCatalogAndHosts(t *testing.T) {
	hosts := RuntimeAllowedHosts()
	if slices.Contains(hosts, "pi.dev") {
		t.Fatal("RuntimeAllowedHosts must never include pi.dev")
	}
	if !slices.Contains(hosts, "github.com") || !slices.Contains(hosts, "registry.npmjs.org") {
		t.Fatalf("RuntimeAllowedHosts missing required hosts: %v", hosts)
	}

	modelMap := DefaultModelMap()
	providers := DefaultProviders()

	for _, tc := range []struct {
		id       string
		provider string
		model    string
		keyEnv   string
		host     string
	}{
		{"minimax-m3", "minimax", "MiniMax-M3", "MINIMAX_API_KEY", "api.minimax.io"},
		{"minimax-m3.1-flash", "minimax", "MiniMax-M3.1-Flash", "MINIMAX_API_KEY", "api.minimax.io"},
		{"minimax-m4", "minimax", "MiniMax-M4", "MINIMAX_API_KEY", "api.minimax.io"},
		{"gpt-6.2-sol", "openai", "gpt-6.2-sol", "OPENAI_API_KEY", "api.openai.com"},
		{"gpt-6.2-astra", "openai", "gpt-6.2-astra", "OPENAI_API_KEY", "api.openai.com"},
		{"gemini-4-neon", "google", "gemini-4-neon", "GEMINI_API_KEY", "generativelanguage.googleapis.com"},
		{"deepseek-v4-flash", "deepseek", "deepseek-v4-flash", "DEEPSEEK_API_KEY", "api.deepseek.com"},
		{"deepseek-v4-flash-vision-exp", "deepseek", "deepseek-v4-flash-vision-exp", "DEEPSEEK_API_KEY", "api.deepseek.com"},
		{"kimi-k3.1-pro", "moonshotai", "kimi-k3.1-pro", "MOONSHOT_API_KEY", "api.moonshot.ai"},
		{"openrouter/qwen/qwen3-coder", "openrouter", "qwen/qwen3-coder", "OPENROUTER_API_KEY", "openrouter.ai"},
		{"anthropic/claude-opus-5-5:high", "anthropic", "claude-opus-5-5:high", "ANTHROPIC_API_KEY", "api.anthropic.com"},
	} {
		got, err := ResolveModel(tc.id, modelMap, providers)
		if err != nil {
			t.Fatalf("ResolveModel(%q) failed: %v", tc.id, err)
		}
		if got.Provider != tc.provider || got.Model != tc.model || got.Access.KeyEnv != tc.keyEnv || got.Access.Host != tc.host {
			t.Fatalf("ResolveModel(%q) mismatch: got %+v", tc.id, got)
		}
	}

	// Refuses unmapped bare id and unknown provider.
	if _, err := ResolveModel("glm-5.3", modelMap, providers); !errors.Is(err, agentrun.ErrSpec) {
		t.Fatalf("expected ErrSpec for unmapped bare id, got %v", err)
	}
	if _, err := ResolveModel("zai/glm-5.3", modelMap, providers); !errors.Is(err, agentrun.ErrSpec) {
		t.Fatalf("expected ErrSpec for unknown provider, got %v", err)
	}
}

func TestPiSummarizeEventsToolCompactionRetriesAndErrors(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"session"}`,
		`not-valid-json`,
		`{"type":"tool_execution_start","toolName":"edit","args":{"path":"src/math.ts"}}`,
		`{"type":"tool_execution_end","toolName":"bash","isError":true}`,
		`{"type":"compaction_end","reason":"threshold","result":{"usage":{"input":100,"output":20,"cacheRead":50,"cacheWrite":10}}}`,
		`{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"errorMessage":"429 rate limited"}`,
		`{"type":"message_end","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet-5-5","stopReason":"stop","usage":{"input":2800,"output":120,"cacheRead":1050,"cacheWrite":1090},"content":[{"type":"text","text":"Fixed math.ts"}]}}`,
		`{"type":"agent_settled"}`,
	}, "\n")

	sum := SummarizeEvents(stream, "anthropic/claude-sonnet-5-5")
	if !sum.Complete || !sum.SawSessionHeader || !sum.Settled || sum.Unparsed != 1 || sum.AnsweredBy != "anthropic/claude-sonnet-5-5" {
		t.Fatalf("unexpected RunSummary: %+v", sum)
	}
	if sum.Usage == nil || sum.Usage.InputTokens != 2900 || sum.Usage.OutputTokens != 140 || sum.Usage.CacheReadTokens != 1100 || sum.Usage.CacheCreationTokens != 1100 {
		t.Fatalf("usage sum mismatch: %+v", sum.Usage)
	}
	for _, want := range []string{
		"[pi] edit src/math.ts",
		"[pi] bash failed",
		"[pi] context compacted (threshold)",
		"[pi] retry 1/3: 429 rate limited",
	} {
		if !slices.Contains(sum.Lines, want) {
			t.Fatalf("expected log line %q in %v", want, sum.Lines)
		}
	}

	// Exhausted retries mark the run failed.
	retried := strings.ReplaceAll(stream, `{"type":"agent_settled"}`, `{"type":"auto_retry_end","success":false,"finalError":"529 overloaded"}`+"\n"+`{"type":"agent_settled"}`)
	sumRetry := SummarizeEvents(retried, "anthropic/claude-sonnet-5-5")
	if sumRetry.Complete || sumRetry.RetryFailure != "529 overloaded" || !slices.Contains(sumRetry.Lines, "[pi] retries exhausted: 529 overloaded") {
		t.Fatalf("expected retry exhaustion failure, got %+v", sumRetry)
	}

	// Missing agent_settled marks incomplete and logs diagnostic line.
	unsettled := `{"type":"session"}` + "\n" + `{"type":"message_end","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet-5-5","stopReason":"stop"}}`
	sumUnsettled := SummarizeEvents(unsettled, "anthropic/claude-sonnet-5-5")
	if sumUnsettled.Complete || !slices.Contains(sumUnsettled.Lines, "[pi] stream ended before agent_settled") {
		t.Fatalf("expected unsettled failure + diagnostic line, got %+v", sumUnsettled)
	}
}

func TestPiProviderConfigFlagsApproveToolsAndLogs(t *testing.T) {
	sbx := &piStubSandbox{
		cliStdout: strings.Join([]string{
			`{"type":"session"}`,
			`{"type":"tool_execution_start","toolName":"edit","args":{"path":"src/app.ts"}}`,
			`{"type":"message_end","message":{"role":"assistant","provider":"deepseek","model":"deepseek-v4-pro","stopReason":"stop","usage":{"input":50,"output":25},"content":[{"type":"text","text":"Done"}]}}`,
			`{"type":"agent_settled"}`,
		}, "\n"),
		patchOut: "diff --git a/src/app.ts b/src/app.ts\n",
	}
	p, err := New(Config{
		SandboxConfig:       SandboxConfig{Sandbox: sbx, CLIPath: "/usr/local/bin/pi"},
		ApproveProjectFiles: true,
		Tools:               []string{"read", "bash", "edit", "write", "grep"},
		CLIPackage:          "@earendil-works/pi-coding-agent@1.0.1",
	})
	if err != nil {
		t.Fatalf("New with approveProjectFiles & bash tool failed: %v", err)
	}
	if p.Name() != "pi" {
		t.Fatalf("unexpected provider name %q", p.Name())
	}

	spec := agentrun.Spec{
		RepoURL:      "https://github.com/acme/widgets",
		Instructions: "Fix the failing test.",
		Model:        "deepseek-v4-pro",
	}
	art, err := p.Run(context.Background(), spec, agentrun.Options{
		Env: map[string]string{
			"DEEPSEEK_API_KEY": "test-fake-deepseek-key-1",
		},
	})
	if err != nil || art.ExitStatus != agentrun.Completed || !sbx.destroyed {
		t.Fatalf("Pi run failed: (%+v, %v, destroyed=%v)", art, err, sbx.destroyed)
	}
	if !strings.Contains(sbx.agentCmd, "'--approve'") || !strings.Contains(sbx.agentCmd, "'read,bash,edit,write,grep'") || !strings.Contains(sbx.agentCmd, "'deepseek/deepseek-v4-pro'") {
		t.Fatalf("Pi CLI args mismatch: %s", sbx.agentCmd)
	}
	if sbx.agentEnv["DEEPSEEK_API_KEY"] != "test-fake-deepseek-key-1" || sbx.agentEnv["PI_OFFLINE"] != "1" || sbx.agentEnv["PI_TELEMETRY"] != "0" {
		t.Fatalf("Pi env mismatch: %+v", sbx.agentEnv)
	}
	if !strings.Contains(art.Logs, "[pi] edit src/app.ts") {
		t.Fatalf("expected tool log line in artifact.Logs, got %q", art.Logs)
	}

	// Missing model key fails before creating sandbox.
	sbxNoKey := &piStubSandbox{}
	p2, err := New(Config{SandboxConfig: SandboxConfig{Sandbox: sbxNoKey, CLIPath: "/usr/local/bin/pi"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p2.Run(context.Background(), agentrun.Spec{
		RepoURL:      "https://github.com/acme/widgets",
		Instructions: "Fix it.",
		Model:        "gpt-5.5",
	}, agentrun.Options{Env: map[string]string{}}); !errors.Is(err, agentrun.ErrNoProvider) || sbxNoKey.created {
		t.Fatalf("expected ErrNoProvider without sandbox creation, got (%v, created=%v)", err, sbxNoKey.created)
	}
}
