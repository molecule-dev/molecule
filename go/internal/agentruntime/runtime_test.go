package agentruntime

import (
	"context"
	"encoding/base64"
	"errors"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

type bareSandbox struct {
	created   bool
	destroyed bool
	lifetime  time.Duration
}

func (*bareSandbox) Name() string { return "bare-sandbox" }
func (b *bareSandbox) Create(_ context.Context, in codesandbox.Create) (codesandbox.Sandbox, error) {
	b.created = true
	b.lifetime = in.Lifetime
	return b, nil
}
func (b *bareSandbox) Get(context.Context, string) (codesandbox.Sandbox, error) { return b, nil }
func (*bareSandbox) Describe(context.Context, string) (codesandbox.Descriptor, error) {
	return codesandbox.Descriptor{}, nil
}
func (*bareSandbox) List(context.Context, codesandbox.Query) ([]codesandbox.Descriptor, error) {
	return nil, nil
}
func (b *bareSandbox) Destroy(context.Context, string) error {
	b.destroyed = true
	return nil
}
func (*bareSandbox) ID() string                     { return "bare-sbx-1" }
func (*bareSandbox) PreviewURL(int) (string, error) { return "", codesandbox.ErrUnsupported }
func (*bareSandbox) Sleep(context.Context) error    { return codesandbox.ErrUnsupported }
func (*bareSandbox) Wake(context.Context) error     { return codesandbox.ErrUnsupported }
func (*bareSandbox) KeepAlive(context.Context, time.Duration) error {
	return codesandbox.ErrUnsupported
}
func (*bareSandbox) Exec(context.Context, string, codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	return codesandbox.ExecResult{}, nil
}
func (*bareSandbox) ReadFile(context.Context, string) ([]byte, error) { return nil, nil }
func (*bareSandbox) WriteFile(context.Context, string, []byte) error  { return nil }
func (*bareSandbox) ReadDir(context.Context, string) ([]codesandbox.DirEntry, error) {
	return nil, nil
}
func (*bareSandbox) DeleteFile(context.Context, string) error { return nil }

type restrictedStub struct {
	bareSandbox
	execs   []string
	allowed [][]string
}

func (r *restrictedStub) Create(_ context.Context, in codesandbox.Create) (codesandbox.Sandbox, error) {
	r.created = true
	r.lifetime = in.Lifetime
	return r, nil
}
func (r *restrictedStub) RestrictNetwork(_ context.Context, hosts []string) error {
	r.allowed = append(r.allowed, slices.Clone(hosts))
	return nil
}
func (*restrictedStub) VerifyNetwork(context.Context, string) error { return nil }
func (r *restrictedStub) Exec(_ context.Context, cmd string, _ codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	r.execs = append(r.execs, cmd)
	switch {
	case cmd == "mktemp -d /tmp/go-agent.XXXXXXXXXX":
		return codesandbox.ExecResult{Stdout: "/tmp/go-agent.test123456\n"}, nil
	case strings.Contains(cmd, "git --no-pager diff"):
		return codesandbox.ExecResult{Stdout: "diff --git a/a b/a\n"}, nil
	default:
		return codesandbox.ExecResult{Stdout: "ok"}, nil
	}
}

func TestAgentRuntimeValidationRedactionAndHosts(t *testing.T) {
	if !ValidConfig(Config{Timeout: 5 * time.Minute, SetupSlack: 4 * time.Minute, ApprovedHosts: []string{"broker.example.org"}}) {
		t.Fatal("valid config rejected")
	}
	for _, bad := range []Config{
		{Timeout: -time.Second},
		{Timeout: 31 * time.Minute},
		{SetupSlack: -time.Second},
		{SetupSlack: 16 * time.Minute},
		{CLIPath: "relative/bin"},
		{CLIPath: "/usr/../bin/cli"},
		{ApprovedHosts: []string{"example.com"}},
		{ApprovedHosts: []string{"127.0.0.1"}},
		{ApprovedHosts: []string{"svc.internal"}},
	} {
		if ValidConfig(bad) {
			t.Fatalf("invalid config accepted: %+v", bad)
		}
	}

	// Secret redactor catches raw, query-escaped, base64, and generic token patterns.
	rawSecret := "my-custom/secret+value=99"
	ghShape := "ghp_" + strings.Repeat("Z", 36)
	antShape := "sk-ant-" + strings.Repeat("Q", 24)
	awsShape := "AKIA" + strings.Repeat("9", 16)
	redact := redactor(map[string]string{"CUSTOM": rawSecret})

	samples := []string{
		rawSecret,
		url.QueryEscape(rawSecret),
		base64.StdEncoding.EncodeToString([]byte(rawSecret)),
		base64.RawURLEncoding.EncodeToString([]byte(rawSecret)),
		"fatal: https://x-access-token:" + ghShape + "@github.com",
		"leaked " + antShape + " and " + awsShape,
		"Authorization: Bearer " + strings.Repeat("B", 24),
	}
	for _, sample := range samples {
		out := redact(sample)
		if !strings.Contains(out, "[REDACTED]") ||
			strings.Contains(out, rawSecret) ||
			strings.Contains(out, ghShape) ||
			strings.Contains(out, antShape) ||
			strings.Contains(out, awsShape) {
			t.Fatalf("secret not redacted in %q -> %q", sample, out)
		}
	}
}

func TestAgentRuntimeRefusesUnrestrictedSandboxAndHonorsInstallFlags(t *testing.T) {
	spec := agentrun.Spec{
		RepoURL:      "https://github.com/acme/widgets",
		Instructions: "Fix the bug.",
	}

	// 1) Bare sandbox without RestrictedNetwork must be refused and destroyed.
	bare := &bareSandbox{}
	artifact, err := Execute(context.Background(), Config{Sandbox: bare}, spec, agentrun.Options{}, Prepared{
		Package: "pkg@1.0.0", Binary: "cli", ModelHost: "api.openai.com", ConfigDirEnv: "CFG",
		Parse: func(string) Summary { return Summary{Complete: true} },
	})
	if err == nil || artifact.ExitStatus != agentrun.Failed || !bare.created || !bare.destroyed {
		t.Fatalf("expected unrestricted sandbox refusal + destroy, got (%+v, %v, created=%v, destroyed=%v)", artifact, err, bare.created, bare.destroyed)
	}

	// 2) Pre-cancelled context does not create any sandbox.
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	unused := &bareSandbox{}
	artifact, err = Execute(cancelledCtx, Config{Sandbox: unused}, spec, agentrun.Options{}, Prepared{
		Package: "pkg@1.0.0", Binary: "cli", ModelHost: "api.openai.com", ConfigDirEnv: "CFG",
		Parse: func(string) Summary { return Summary{Complete: true} },
	})
	if !errors.Is(err, context.Canceled) || artifact.ExitStatus != agentrun.Cancelled || unused.created {
		t.Fatalf("expected cancelled without sandbox creation, got (%+v, %v, created=%v)", artifact, err, unused.created)
	}

	// 3) IgnoreScripts, SetupSlack, and Summary.Lines forwarding.
	stub := &restrictedStub{}
	var seenLogs []string
	artifact, err = Execute(context.Background(), Config{
		Sandbox:    stub,
		Timeout:    2 * time.Minute,
		SetupSlack: 4 * time.Minute,
	}, spec, agentrun.Options{
		OnLog: func(line string) { seenLogs = append(seenLogs, line) },
	}, Prepared{
		Package:       "@earendil-works/pi-coding-agent@1.0.0",
		Binary:        "pi",
		ModelHost:     "api.anthropic.com",
		ConfigDirEnv:  "PI_CODING_AGENT_DIR",
		IgnoreScripts: true,
		Parse: func(string) Summary {
			return Summary{
				Complete: true,
				Lines:    []string{"[pi] edit src/app.ts"},
				Text:     "All done",
			}
		},
	})
	if err != nil || artifact.ExitStatus != agentrun.Completed {
		t.Fatalf("expected completed run, got (%+v, %v)", artifact, err)
	}
	if stub.lifetime != 6*time.Minute {
		t.Fatalf("expected lifetime=timeout+SetupSlack (6m), got %v", stub.lifetime)
	}
	foundInstall := false
	for _, cmd := range stub.execs {
		if strings.Contains(cmd, "npm install") && strings.Contains(cmd, "--ignore-scripts") {
			foundInstall = true
		}
	}
	if !foundInstall {
		t.Fatalf("expected npm install with --ignore-scripts, execs=%v", stub.execs)
	}
	if !slices.Contains(seenLogs, "[pi] edit src/app.ts") || !strings.Contains(artifact.Logs, "[pi] edit src/app.ts") {
		t.Fatalf("Summary.Lines were not forwarded to logs/OnLog: logs=%q seen=%v", artifact.Logs, seenLogs)
	}
}
