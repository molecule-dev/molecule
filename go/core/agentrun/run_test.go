package agentrun

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type testRuntime string

func (p testRuntime) Name() string { return string(p) }
func (testRuntime) Run(ctx context.Context, spec Spec, options Options) (Artifact, error) {
	return Artifact{ExitStatus: Completed}, ctx.Err()
}

func TestAgentRunRegistryAndCredentialEnvelope(t *testing.T) {
	registry := new(bond.Registry)
	if _, err := RequireProvider(registry); !errors.Is(err, ErrNoProvider) || HasProvider(nil) {
		t.Fatal("missing runtime did not fail closed")
	}
	if err := SetProvider(registry, testRuntime("go-test-runtime")); err != nil {
		t.Fatal(err)
	}
	if p, err := RequireProvider(registry); err != nil || p.Name() != "go-test-runtime" || !HasProvider(registry) {
		t.Fatalf("registered runtime did not resolve: %v", err)
	}
	if err := SetProvider(registry, nil); err == nil {
		t.Fatal("nil provider replaced an isolated runtime")
	}
	const fixture = "go-local-fixture-secret"
	options := Options{Env: map[string]string{"GO_FIXTURE_SECRET": fixture}, OnLog: func(string) {}}
	wire, err := json.Marshal(options)
	if err != nil || len(wire) == 0 || strings.Contains(string(wire), fixture) || strings.Contains(fmt.Sprintf("%#v", options), fixture) {
		t.Fatal("ephemeral options exposed credentials")
	}
}

func TestAgentRunSpecAndWholeRunTimeout(t *testing.T) {
	spec := Spec{RepoURL: "https://code.example.com/go-fixtures/example.git", BaseBranch: "feature/go-contract", Instructions: "Run unit tests."}
	if err := spec.Validate(); err != nil {
		t.Fatal(err)
	}
	if budget, err := spec.Timeout(0); err != nil || budget != DefaultTimeout {
		t.Fatalf("default run budget was invalid: %v %v", budget, err)
	}
	spec.TimeoutMs = 5432
	if budget, err := spec.Timeout(3 * time.Second); err != nil || budget != 5432*time.Millisecond {
		t.Fatalf("configured run budget was invalid: %v %v", budget, err)
	}
	for _, unsafe := range []Spec{
		{RepoURL: "http://code.example.com/go-fixtures/example.git", Instructions: spec.Instructions},
		{RepoURL: "https://user@code.example.com/go-fixtures/example.git", Instructions: spec.Instructions},
		{RepoURL: spec.RepoURL, BaseBranch: "--upload-pack", Instructions: spec.Instructions},
		{RepoURL: spec.RepoURL, Instructions: spec.Instructions, TimeoutMs: 1 << 62},
		{RepoURL: spec.RepoURL},
	} {
		if err := unsafe.Validate(); !errors.Is(err, ErrSpec) {
			t.Fatal("an invalid task specification did not fail closed")
		}
	}
}
