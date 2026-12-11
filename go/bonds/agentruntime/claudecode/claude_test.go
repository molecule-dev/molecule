package claudecode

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

type stubSandbox struct {
	created    bool
	destroyed  bool
	allowed    [][]string
	execs      []string
	agentEnv   map[string]string
	cliStdout  string
	cliExit    int
	patchOut   string
	denyVerify bool
}

func (*stubSandbox) Name() string { return "claude-stub-sandbox" }
func (s *stubSandbox) Create(context.Context, codesandbox.Create) (codesandbox.Sandbox, error) {
	s.created = true
	return s, nil
}
func (s *stubSandbox) Get(context.Context, string) (codesandbox.Sandbox, error) { return s, nil }
func (*stubSandbox) Describe(context.Context, string) (codesandbox.Descriptor, error) {
	return codesandbox.Descriptor{}, nil
}
func (*stubSandbox) List(context.Context, codesandbox.Query) ([]codesandbox.Descriptor, error) {
	return nil, nil
}
func (s *stubSandbox) Destroy(context.Context, string) error {
	s.destroyed = true
	return nil
}
func (*stubSandbox) ID() string                     { return "claude-sbx-1" }
func (*stubSandbox) PreviewURL(int) (string, error) { return "", codesandbox.ErrUnsupported }
func (*stubSandbox) Sleep(context.Context) error    { return codesandbox.ErrUnsupported }
func (*stubSandbox) Wake(context.Context) error     { return codesandbox.ErrUnsupported }
func (*stubSandbox) KeepAlive(context.Context, time.Duration) error {
	return codesandbox.ErrUnsupported
}
func (*stubSandbox) ReadFile(context.Context, string) ([]byte, error) {
	return nil, codesandbox.ErrUnsupported
}
func (*stubSandbox) WriteFile(context.Context, string, []byte) error { return nil }
func (*stubSandbox) ReadDir(context.Context, string) ([]codesandbox.DirEntry, error) {
	return nil, codesandbox.ErrUnsupported
}
func (*stubSandbox) DeleteFile(context.Context, string) error { return nil }
func (s *stubSandbox) RestrictNetwork(_ context.Context, hosts []string) error {
	s.allowed = append(s.allowed, slices.Clone(hosts))
	return nil
}
func (s *stubSandbox) VerifyNetwork(context.Context, string) error {
	if s.denyVerify {
		return codesandbox.ErrUnsupported
	}
	return nil
}
func (s *stubSandbox) Exec(_ context.Context, cmd string, opts codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	s.execs = append(s.execs, cmd)
	switch {
	case cmd == "mktemp -d /tmp/go-agent.XXXXXXXXXX":
		return codesandbox.ExecResult{Stdout: "/tmp/go-agent.claude0001\n"}, nil
	case strings.Contains(cmd, "go-agent-instructions.md"):
		s.agentEnv = opts.Environment
		return codesandbox.ExecResult{Stdout: s.cliStdout, ExitCode: s.cliExit}, nil
	case strings.Contains(cmd, "git --no-pager diff"):
		return codesandbox.ExecResult{Stdout: s.patchOut}, nil
	default:
		return codesandbox.ExecResult{}, nil
	}
}

func TestClaudeCodeConfigHostsAndSummarize(t *testing.T) {
	hosts := RuntimeAllowedHosts()
	for _, want := range []string{"api.anthropic.com", "github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "registry.npmjs.org"} {
		if !slices.Contains(hosts, want) {
			t.Fatalf("RuntimeAllowedHosts missing %q: %v", want, hosts)
		}
	}

	if _, err := New(Config{CLIPackage: "@anthropic-ai/claude-code@latest"}); !errors.Is(err, agentrun.ErrSpec) {
		t.Fatalf("expected ErrSpec for unpinned @latest package, got %v", err)
	}
	if _, err := New(Config{DefaultModel: "gpt-6.2-sol"}); !errors.Is(err, agentrun.ErrSpec) {
		t.Fatalf("expected ErrSpec for non-claude default model, got %v", err)
	}

	// Summarize parses progress lines before final JSON, modelUsage, usage fallback, and is_error.
	s1 := summarize("starting...\n{\"type\":\"result\",\"is_error\":false,\"result\":\"done\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5}}\n")
	if !s1.Complete || s1.Text != "done" || s1.Usage == nil || s1.Usage.InputTokens != 10 || s1.Usage.OutputTokens != 5 {
		t.Fatalf("unexpected usage-fallback summary: %+v", s1)
	}
	s2 := summarize(`{"type":"result","is_error":true,"result":"rate limited"}`)
	if s2.Complete || s2.Text != "rate limited" {
		t.Fatalf("is_error=true should not be complete: %+v", s2)
	}
	s3 := summarize(`{"type":"result","is_error":false,"result":"ok","modelUsage":{"claude-sonnet-5-5":{"inputTokens":40,"outputTokens":15,"cacheReadInputTokens":8,"cacheCreationInputTokens":2}}}`)
	if !s3.Complete || s3.Usage == nil || s3.Usage.CacheReadTokens != 8 || s3.Usage.CacheCreationTokens != 2 {
		t.Fatalf("modelUsage summary mismatch: %+v", s3)
	}
	if s4 := summarize("not json at all"); s4.Complete {
		t.Fatal("non-JSON stdout marked complete")
	}
}

func TestClaudeCodeRunBrokerAuthAndValidation(t *testing.T) {
	spec := agentrun.Spec{
		RepoURL:      "https://github.com/acme/widgets",
		Instructions: "Fix the failing test.",
		Model:        "claude-opus-5-5",
	}
	ghToken := "ghp_" + strings.Repeat("a", 36)
	brokerToken := "test-fake-broker-token-01"

	// 1) Missing Anthropic credentials fails before creating any sandbox.
	sbx := &stubSandbox{}
	p, err := New(Config{SandboxConfig: SandboxConfig{Sandbox: sbx}})
	if err != nil {
		t.Fatal(err)
	}
	if p.Name() != "claude-code" {
		t.Fatalf("unexpected provider name %q", p.Name())
	}
	if art, err := p.Run(context.Background(), spec, agentrun.Options{Env: map[string]string{"GITHUB_TOKEN": ghToken}}); !errors.Is(err, agentrun.ErrNoProvider) || art.ExitStatus != agentrun.Failed || sbx.created {
		t.Fatalf("expected ErrNoProvider without sandbox create, got (%+v, %v, created=%v)", art, err, sbx.created)
	}

	// 2) Unapproved ANTHROPIC_BASE_URL is refused; approved HTTPS broker URL is passed through and allowlisted.
	if _, err := p.Run(context.Background(), spec, agentrun.Options{
		Env: map[string]string{
			"ANTHROPIC_AUTH_TOKEN": brokerToken,
			"ANTHROPIC_BASE_URL":   "https://broker.example.org/mcp",
		},
	}); !errors.Is(err, agentrun.ErrSpec) {
		t.Fatalf("expected ErrSpec for unapproved ANTHROPIC_BASE_URL, got %v", err)
	}
	if _, err := p.Run(context.Background(), spec, agentrun.Options{
		Env: map[string]string{
			"ANTHROPIC_AUTH_TOKEN": brokerToken,
			"ANTHROPIC_BASE_URL":   "http://api.anthropic.com",
		},
	}); !errors.Is(err, agentrun.ErrSpec) {
		t.Fatalf("expected ErrSpec for non-HTTPS ANTHROPIC_BASE_URL, got %v", err)
	}

	sbxApproved := &stubSandbox{
		cliStdout: `{"type":"result","is_error":false,"result":"fixed","usage":{"input_tokens":12,"output_tokens":4}}`,
		patchOut:  "diff --git a/f b/f\n+++ b/f\n",
	}
	pApproved, err := New(Config{
		SandboxConfig: SandboxConfig{
			Sandbox:       sbxApproved,
			ApprovedHosts: []string{"broker.example.org"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	art, err := pApproved.Run(context.Background(), spec, agentrun.Options{
		Env: map[string]string{
			"GITHUB_TOKEN":         ghToken,
			"ANTHROPIC_AUTH_TOKEN": brokerToken,
			"ANTHROPIC_BASE_URL":   "https://broker.example.org/mcp",
			"ARBITRARY_KEY":        "must-not-passthrough",
		},
	})
	if err != nil || art.ExitStatus != agentrun.Completed || !sbxApproved.destroyed {
		t.Fatalf("approved broker run failed: (%+v, %v, destroyed=%v)", art, err, sbxApproved.destroyed)
	}
	if sbxApproved.agentEnv["ANTHROPIC_BASE_URL"] != "https://broker.example.org/mcp" ||
		sbxApproved.agentEnv["ANTHROPIC_AUTH_TOKEN"] != brokerToken {
		t.Fatalf("broker env not forwarded: %+v", sbxApproved.agentEnv)
	}
	if _, leaked := sbxApproved.agentEnv["ARBITRARY_KEY"]; leaked {
		t.Fatal("ARBITRARY_KEY leaked into Claude agent env")
	}
	if _, leaked := sbxApproved.agentEnv["GITHUB_TOKEN"]; leaked {
		t.Fatal("GITHUB_TOKEN leaked into Claude agent env")
	}
	if len(sbxApproved.allowed) < 2 || !slices.Equal(sbxApproved.allowed[1], []string{"broker.example.org"}) {
		t.Fatalf("second network restriction did not narrow to broker host: %+v", sbxApproved.allowed)
	}
	// Verify pinned CLI install without @latest and without --ignore-scripts (Claude needs postinstall).
	installFound := false
	for _, cmd := range sbxApproved.execs {
		if strings.Contains(cmd, "npm install") && strings.Contains(cmd, DefaultPackage) && !strings.Contains(cmd, "--ignore-scripts") {
			installFound = true
		}
	}
	if !installFound {
		t.Fatalf("expected pinned npm install of %s, execs=%v", DefaultPackage, sbxApproved.execs)
	}

	// 3) is_error: true from CLI fails run and still destroys sandbox.
	sbxErr := &stubSandbox{
		cliStdout: `{"type":"result","is_error":true,"result":"credit balance too low"}`,
	}
	pErr, err := New(Config{SandboxConfig: SandboxConfig{Sandbox: sbxErr, CLIPath: "/usr/local/bin/claude"}})
	if err != nil {
		t.Fatal(err)
	}
	art, err = pErr.Run(context.Background(), spec, agentrun.Options{
		Env: map[string]string{"ANTHROPIC_API_KEY": "test-fake-anthropic-key-1"},
	})
	if err == nil || art.ExitStatus != agentrun.Failed || !sbxErr.destroyed {
		t.Fatalf("expected failed run on is_error=true, got (%+v, %v, destroyed=%v)", art, err, sbxErr.destroyed)
	}
}
