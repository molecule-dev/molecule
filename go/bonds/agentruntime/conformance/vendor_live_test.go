package conformance

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/agentruntime/claudecode"
	"github.com/molecule-dev/molecule/go/bonds/agentruntime/pi"
	"github.com/molecule-dev/molecule/go/bonds/codesandbox/e2b"
	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestHostedAgentProducesScopedPatch(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_HOSTED_AGENT") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("requires the configured E2B key and explicit live-agent opt-in")
	}
	for _, fixture := range []struct {
		name, credentialEnv, model string
		newProvider                func(codesandbox.Provider) (agentrun.Provider, error)
	}{
		{
			name:          "claude-code",
			credentialEnv: "ANTHROPIC_API_KEY",
			model:         "claude-haiku-4-5-20251001",
			newProvider: func(sandbox codesandbox.Provider) (agentrun.Provider, error) {
				return claudecode.New(claudecode.Config{SandboxConfig: claudecode.SandboxConfig{Sandbox: sandbox}})
			},
		},
		{
			name:          "pi",
			credentialEnv: "OPENAI_API_KEY",
			model:         "openai/gpt-4.1-mini",
			newProvider: func(sandbox codesandbox.Provider) (agentrun.Provider, error) {
				return pi.New(pi.Config{SandboxConfig: pi.SandboxConfig{Sandbox: sandbox}})
			},
		},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			secret := os.Getenv(fixture.credentialEnv)
			if secret == "" {
				t.Skip("requires the configured inference key for this runtime")
			}
			sandbox, err := e2b.New(e2b.Config{Scope: "go-agent-" + strings.ToLower(rand.Text()), Template: "base"})
			if err != nil {
				t.Fatal("could not configure the scoped E2B agent sandbox")
			}
			runtime, err := fixture.newProvider(sandbox)
			if err != nil {
				t.Fatal("could not configure the live agent runtime")
			}
			artifact, err := runtime.Run(t.Context(), agentrun.Spec{
				RepoURL: "https://github.com/octocat/Hello-World.git", BaseBranch: "master",
				Instructions: "Create exactly one file named go-live-agent-proof.txt. Write the single line go-live-agent-proof followed by a newline. Leave existing files alone. Use only the file tools and do not commit or push.",
				TimeoutMs:    (6 * time.Minute).Milliseconds(), Model: fixture.model,
			}, agentrun.Options{Env: map[string]string{fixture.credentialEnv: secret}})
			if artifact.SandboxID != "" {
				cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				if _, lookup := sandbox.Get(cleanup, artifact.SandboxID); !errors.Is(lookup, codesandbox.ErrNotFound) {
					_ = sandbox.Destroy(cleanup, artifact.SandboxID)
					t.Fatal("the disposable agent sandbox survived the run")
				}
			}
			if err != nil || artifact.ExitStatus != agentrun.Completed {
				t.Fatalf("the agent did not complete the fixture edit (%s)", hostedAgentFailure(err))
			}
			if artifact.SandboxID == "" || !strings.Contains(artifact.Logs, "Verified sandbox network policy.") ||
				artifact.Usage == nil || artifact.Usage.InputTokens <= 0 || artifact.Usage.OutputTokens <= 0 {
				t.Fatal("the agent omitted its network proof, sandbox identity or inference usage")
			}
			const path = "diff --git a/go-live-agent-proof.txt b/go-live-agent-proof.txt\n"
			if strings.Count(artifact.Patch, "diff --git ") != 1 || !strings.HasPrefix(artifact.Patch, path) ||
				!strings.HasSuffix(artifact.Patch, "+go-live-agent-proof\n") ||
				strings.Contains(artifact.Patch, secret) || strings.Contains(artifact.Logs, secret) {
				t.Fatal("the exported patch or logs escaped the edit fixture")
			}
		})
	}
}

func hostedAgentFailure(err error) string {
	if err != nil {
		switch err.Error() {
		case "agent run: sandbox creation failed", "agent run: sandbox restrictions could not be verified",
			"agent run: could not allocate a private workspace", "agent run: could not create private CLI settings",
			"agent run: could not stage task instructions",
			"agent run: pinned Node.js installation failed",
			"agent run: repository clone failed", "agent run: pinned CLI installation failed",
			"agent run: CLI execution failed", "agent run: CLI did not complete the edit",
			"agent run: patch collection failed", "agent run: patch could not pass export checks":
			return err.Error()
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return "deadline exceeded"
		}
	}
	return "unclassified failure"
}
