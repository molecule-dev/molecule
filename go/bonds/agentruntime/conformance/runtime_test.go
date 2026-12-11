package conformance

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/agentruntime/claudecode"
	"github.com/molecule-dev/molecule/go/bonds/agentruntime/pi"
	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const instructions = "Update the README with the new configuration command."
const patch = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-Old docs\n+Go docs\n"
const fixtureWorkspace = "/tmp/go-agent.fixture001"

var repoToken = "ghp_" + strings.Repeat("R", 36)
var modelToken = fmt.Sprintf("go-inference-fixture-%04d", 202)

type fixture struct {
	t                *testing.T
	variant          string
	created          bool
	destroyed        bool
	allowed          []string
	verified         []string
	denied           bool
	commands         int
	clone            bool
	helper           bool
	prompt           bool
	model            bool
	emitCredential   bool
	block            bool
	piModel          string
	piStopReason     string
	invalidWorkspace bool
}

func (*fixture) Name() string { return "go-agent-test-sandbox" }

func (f *fixture) Create(_ context.Context, input codesandbox.Create) (codesandbox.Sandbox, error) {
	if len(input.Env) != 0 || !strings.HasPrefix(input.ProjectID, "go-agent-") || input.Lifetime <= 0 {
		f.t.Fatal("sandbox provisioned with credentials or without a bounded project id")
	}
	f.created = true
	return f, nil
}

func (f *fixture) Get(context.Context, string) (codesandbox.Sandbox, error) { return f, nil }
func (*fixture) Describe(context.Context, string) (codesandbox.Descriptor, error) {
	return codesandbox.Descriptor{}, nil
}
func (*fixture) List(context.Context, codesandbox.Query) ([]codesandbox.Descriptor, error) {
	return nil, nil
}
func (f *fixture) Destroy(ctx context.Context, id string) error {
	if id != f.ID() || ctx.Err() != nil {
		f.t.Fatal("sandbox cleanup was mis-scoped or used a canceled context")
	}
	f.destroyed = true
	return nil
}

func (*fixture) ID() string                                     { return "go-sandbox-fixture" }
func (*fixture) PreviewURL(int) (string, error)                 { return "", codesandbox.ErrUnsupported }
func (*fixture) Sleep(context.Context) error                    { return codesandbox.ErrUnsupported }
func (*fixture) Wake(context.Context) error                     { return codesandbox.ErrUnsupported }
func (*fixture) KeepAlive(context.Context, time.Duration) error { return codesandbox.ErrUnsupported }

func (f *fixture) RestrictNetwork(_ context.Context, hosts []string) error {
	if len(f.allowed) == 0 && (f.commands != 0 || !slices.Contains(hosts, "github.com")) ||
		len(f.allowed) != 0 && (len(hosts) != 1 || !f.clone || f.helper || !f.prompt || f.model) || slices.Contains(hosts, "example.com") {
		f.t.Fatal("late or invalid network restriction")
	}
	f.allowed = slices.Clone(hosts)
	f.verified = nil
	return nil
}

func (f *fixture) VerifyNetwork(_ context.Context, host string) error {
	if f.model || !slices.Contains(f.allowed, host) || len(f.allowed) > 1 && f.commands != 0 {
		f.t.Fatal("network was checked after credentials could reach a guest")
	}
	f.verified = append(f.verified, host)
	if f.denied {
		return codesandbox.ErrUnsupported
	}
	return nil
}

func (f *fixture) Exec(ctx context.Context, command string, options codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	f.commands++
	if !slices.Equal(f.allowed, f.verified) || strings.Contains(command, repoToken) || strings.Contains(command, modelToken) || strings.Contains(command, instructions) {
		f.t.Fatal("command ran before egress proof or carried sensitive content in argv")
	}
	var result codesandbox.ExecResult
	switch {
	case command == "mktemp -d /tmp/go-agent.XXXXXXXXXX":
		if f.commands != 1 || f.clone || len(options.Environment) != 0 {
			f.t.Fatal("workspace allocation used a credential or ran after the clone")
		}
		result.Stdout = fixtureWorkspace + "\n"
		if f.invalidWorkspace {
			result.Stdout += "/go-untrusted\n"
		}
	case strings.Contains(command, "clone --depth 1"):
		if options.Environment["GITHUB_TOKEN"] != repoToken || options.Environment["ANTHROPIC_API_KEY"] != "" || !f.helper ||
			!strings.Contains(command, "--branch 'go-topic'") || !strings.HasSuffix(command, "'"+fixtureWorkspace+"/repo'") {
			f.t.Fatal("clone did not use the separate transient Git credential")
		}
		f.clone = true
	case strings.Contains(command, "go-agent-instructions.md"):
		if !f.clone || f.helper || !f.prompt || options.Directory != fixtureWorkspace+"/repo" || strings.Contains(command, "dangerously-skip-permissions") ||
			options.Environment["GITHUB_TOKEN"] != "" || options.Environment["UNRELATED_KEY"] != "" {
			f.t.Fatal("CLI launch escaped the isolated edit workspace or its credential envelope")
		}
		f.model = true
		if f.block {
			<-ctx.Done()
			return result, ctx.Err()
		}
		if f.variant == "pi" {
			if options.Environment["OPENAI_API_KEY"] != modelToken || options.Environment["ANTHROPIC_API_KEY"] != "" ||
				options.Environment["PI_CODING_AGENT_DIR"] != fixtureWorkspace+"/.go-agent-config" ||
				!strings.Contains(command, "'openai/gpt-6.2-sol'") || !strings.Contains(command, "--no-approve") {
				f.t.Fatal("Pi model or credential selection diverged")
			}
			model := f.piModel
			if model == "" {
				model = "gpt-6.2-sol"
			}
			stopReason := f.piStopReason
			if stopReason == "" {
				stopReason = "stop"
			}
			result.Stdout = fmt.Sprintf(`{"type":"session"}
{"type":"message_end","message":{"role":"assistant","provider":"openai","model":%q,"stopReason":%q,"usage":{"input":21,"output":12,"cacheRead":4},"content":[{"type":"text","text":%q}]}}
{"type":"agent_settled"}
`, model, stopReason, "Finished edit. "+modelToken)
		} else {
			if options.Environment["ANTHROPIC_API_KEY"] != modelToken || options.Environment["OPENAI_API_KEY"] != "" ||
				options.Environment["CLAUDE_CONFIG_DIR"] != fixtureWorkspace+"/.go-agent-config" ||
				!strings.Contains(command, "'--permission-mode' 'acceptEdits'") {
				f.t.Fatal("Claude invocation did not use the confined edit permission mode")
			}
			result.Stdout = fmt.Sprintf(`{"type":"result","is_error":false,"result":%q,"modelUsage":{"go-fixture":{"inputTokens":21,"outputTokens":12,"cacheReadInputTokens":4}}}`, "Finished edit. "+modelToken)
		}
	case strings.Contains(command, "git --no-pager diff"):
		if !f.model || len(options.Environment) != 0 || options.Directory != fixtureWorkspace+"/repo" {
			f.t.Fatal("patch collection inherited a credential or did not follow the CLI")
		}
		result.Stdout = patch
		if f.emitCredential {
			result.Stdout += "+" + modelToken + "\n"
		}
	case strings.Contains(command, "chmod 0700"), strings.Contains(command, "mkdir -p"):
	default:
		f.t.Fatal("unexpected workspace command")
	}
	return result, nil
}

func (*fixture) ReadFile(context.Context, string) ([]byte, error) {
	return nil, codesandbox.ErrUnsupported
}
func (f *fixture) WriteFile(_ context.Context, path string, content []byte) error {
	if strings.Contains(string(content), repoToken) || strings.Contains(string(content), modelToken) || !slices.Equal(f.allowed, f.verified) {
		f.t.Fatal("secret wrote to a guest file or before verification")
	}
	if path == fixtureWorkspace+"/.go-agent-askpass" {
		f.helper = true
	} else if path == fixtureWorkspace+"/go-agent-instructions.md" && string(content) == instructions {
		f.prompt = true
	} else {
		f.t.Fatal("unexpected guest file")
	}
	return nil
}
func (*fixture) ReadDir(context.Context, string) ([]codesandbox.DirEntry, error) {
	return nil, codesandbox.ErrUnsupported
}
func (f *fixture) DeleteFile(_ context.Context, path string) error {
	if path != fixtureWorkspace+"/.go-agent-askpass" || !f.helper {
		return codesandbox.ErrFileNotFound
	}
	f.helper = false
	return nil
}

func testSpec() agentrun.Spec {
	return agentrun.Spec{RepoURL: "https://github.com/molecule/go-agent-fixture", BaseBranch: "go-topic", Instructions: instructions}
}

func credentials() map[string]string {
	return map[string]string{"GITHUB_TOKEN": repoToken, "ANTHROPIC_API_KEY": modelToken, "OPENAI_API_KEY": modelToken, "UNRELATED_KEY": "go-unrelated-fixture"}
}

func TestAgentRuntimesProduceAConfinedPatch(t *testing.T) {
	for _, kind := range []string{"claude-code", "pi"} {
		t.Run(kind, func(t *testing.T) {
			guest := &fixture{t: t, variant: kind}
			var provider agentrun.Provider
			var err error
			switch kind {
			case "claude-code":
				provider, err = claudecode.New(claudecode.Config{SandboxConfig: claudecode.SandboxConfig{Sandbox: guest, CLIPath: "/usr/local/bin/claude"}})
			case "pi":
				provider, err = pi.New(pi.Config{SandboxConfig: pi.SandboxConfig{Sandbox: guest, CLIPath: "/usr/local/bin/pi"}, DefaultModel: "gpt-6.2-sol"})
			}
			if err != nil {
				t.Fatal(err)
			}
			out, err := provider.Run(t.Context(), testSpec(), agentrun.Options{Env: credentials(), OnLog: func(string) { panic("go-log-sink") }})
			if err != nil || out.Patch != patch || out.ExitStatus != agentrun.Completed || !guest.destroyed || !guest.model {
				t.Fatalf("coding runtime did not produce a scoped patch and teardown: %v", err)
			}
			if out.Usage == nil || out.Usage.InputTokens != 21 || out.Usage.OutputTokens != 12 || out.Usage.CacheReadTokens != 4 {
				t.Fatal("token usage missing from CLI receipt")
			}
			if strings.Contains(out.Logs, modelToken) || strings.Contains(out.Logs, repoToken) || !strings.Contains(out.Logs, "[REDACTED]") {
				t.Fatal("runtime logs did not redact the credential")
			}
		})
	}
}

func TestCodingRuntimeBlocksUnverifiedNetworkAndPatchSecrets(t *testing.T) {
	for _, mode := range []string{"network", "patch", "invalid-workspace", "invalid-host", "invalid-repo"} {
		t.Run(mode, func(t *testing.T) {
			guest := &fixture{t: t, variant: "claude-code", denied: mode == "network", emitCredential: mode == "patch", invalidWorkspace: mode == "invalid-workspace"}
			provider, err := claudecode.New(claudecode.Config{SandboxConfig: claudecode.SandboxConfig{Sandbox: guest, CLIPath: "/usr/local/bin/claude"}})
			if err != nil {
				t.Fatal(err)
			}
			spec := testSpec()
			if mode == "invalid-host" {
				spec.AllowedHosts = []string{"unapproved.example.org"}
			} else if mode == "invalid-repo" {
				spec.RepoURL = "https://github.com/molecule/../fixture"
			}
			out, err := provider.Run(t.Context(), spec, agentrun.Options{Env: credentials()})
			if err == nil || out.ExitStatus != agentrun.Failed || out.Patch != "" || strings.Contains(err.Error(), modelToken) {
				t.Fatal("unsafe task unexpectedly produced an export")
			}
			if mode == "network" && (!guest.destroyed || guest.commands != 0) || mode == "patch" && !guest.destroyed ||
				mode == "invalid-workspace" && (!guest.destroyed || guest.commands != 1 || guest.clone || guest.helper) ||
				(mode == "invalid-host" || mode == "invalid-repo") && guest.created {
				t.Fatal("input or egress gates failed to stop execution or clean up")
			}
		})
	}
}

func TestAgentRunTimeoutStillDestroysTheGuest(t *testing.T) {
	guest := &fixture{t: t, variant: "pi", block: true}
	provider, err := pi.New(pi.Config{SandboxConfig: pi.SandboxConfig{Sandbox: guest, CLIPath: "/usr/local/bin/pi"}, DefaultModel: "gpt-6.2-sol"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 1500*time.Millisecond)
	defer cancel()
	out, err := provider.Run(ctx, testSpec(), agentrun.Options{Env: credentials()})
	if err == nil || errors.Is(err, agentrun.ErrSpec) || out.ExitStatus != agentrun.TimedOut || !guest.destroyed || !guest.model || out.Patch != "" {
		t.Fatalf("whole-run deadline or cleanup was lost: %v", err)
	}
}

func TestPiRefusesACompletedResultFromAnotherModel(t *testing.T) {
	guest := &fixture{t: t, variant: "pi", piModel: "go-unexpected-model"}
	provider, err := pi.New(pi.Config{SandboxConfig: pi.SandboxConfig{Sandbox: guest, CLIPath: "/usr/local/bin/pi"}, DefaultModel: "gpt-6.2-sol"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := provider.Run(t.Context(), testSpec(), agentrun.Options{Env: credentials()})
	if err == nil || out.ExitStatus != agentrun.Failed || out.Patch != "" || !guest.destroyed || !guest.model {
		t.Fatal("a substituted model produced a completed run or left the sandbox open")
	}
}

func TestPiPreservesASettledCancellation(t *testing.T) {
	guest := &fixture{t: t, variant: "pi", piStopReason: "aborted"}
	provider, err := pi.New(pi.Config{SandboxConfig: pi.SandboxConfig{Sandbox: guest, CLIPath: "/usr/local/bin/pi"}, DefaultModel: "gpt-6.2-sol"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := provider.Run(t.Context(), testSpec(), agentrun.Options{Env: credentials()})
	if !errors.Is(err, context.Canceled) || out.ExitStatus != agentrun.Cancelled || out.Patch != "" || !guest.destroyed || !guest.model {
		t.Fatal("a settled model cancellation lost its status or sandbox cleanup")
	}
}
