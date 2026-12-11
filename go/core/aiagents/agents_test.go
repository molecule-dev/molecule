package aiagents

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type testAgent string

func (p testAgent) Name() string { return string(p) }
func (p testAgent) Run(ctx context.Context, input Input) (Result, error) {
	return Result{Output: input.Task}, ctx.Err()
}

func TestAIAgentsExplicitDefaultAndNamedResolution(t *testing.T) {
	registry := new(bond.Registry)
	if _, err := RequireProvider(registry); !errors.Is(err, ErrNoProvider) || HasProvider(nil) {
		t.Fatal("unconfigured registry did not report its state")
	}
	if err := SetNamedProvider(registry, "go-first", testAgent("first")); err != nil {
		t.Fatal(err)
	}
	if p, err := RequireProvider(registry); err != nil || p.Name() != "first" {
		t.Fatalf("sole named provider did not resolve as the fallback: %v", err)
	}
	if err := SetNamedProvider(registry, "go-second", testAgent("second")); err != nil {
		t.Fatal(err)
	}
	if _, err := RequireProvider(registry); !errors.Is(err, ErrAmbiguous) || HasProvider(registry) ||
		!HasNamedProvider(registry, "go-second") {
		t.Fatalf("ambiguous named registry chose a provider: %v", err)
	}
	all, err := NamedProviders(registry)
	if err != nil || len(all) != 2 {
		t.Fatalf("named registry snapshot: %v", err)
	}
	delete(all, "go-second")
	if !HasNamedProvider(registry, "go-second") {
		t.Fatal("changing a snapshot mutated the original registry")
	}
	if err := SetProvider(registry, testAgent("default")); err != nil {
		t.Fatal(err)
	}
	p, err := RequireProvider(registry)
	if err != nil || p.Name() != "default" {
		t.Fatalf("explicit provider did not take precedence: %v", err)
	}
	result, err := p.Run(t.Context(), Input{Task: "go-fixture task"})
	if err != nil || result.Output != "go-fixture task" {
		t.Fatalf("bound agent did not receive its task: %v", err)
	}
}

func TestAIAgentsAcceptsExactlyOneInitialConversation(t *testing.T) {
	history := []ai.Message{{Role: ai.User}}
	for _, input := range []Input{{Task: "go-task"}, {Messages: history}} {
		if err := input.Validate(); err != nil {
			t.Fatalf("valid conversation was rejected: %v", err)
		}
	}
	for _, input := range []Input{{}, {Task: "go-task", Messages: history}, {Task: "  "}, {Task: "go-task", MaxSteps: -1}} {
		if err := input.Validate(); !errors.Is(err, ErrInput) {
			t.Fatalf("invalid conversation was accepted: %v", err)
		}
	}
}
