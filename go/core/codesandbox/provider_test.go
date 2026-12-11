package codesandbox

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type namedFixtureProvider struct {
	Provider
	providerName string
	idle         IdleAction
}

func (p namedFixtureProvider) Name() string                  { return p.providerName }
func (p namedFixtureProvider) DefaultIdleAction() IdleAction { return p.idle }

func TestProviderRegistrySingletonAndNamedSlots(t *testing.T) {
	var registry bond.Registry

	if HasProvider(nil, "") || HasProvider(nil, "sprites") {
		t.Fatal("nil registry reported a registered provider")
	}
	if _, ok := GetProvider(nil, ""); ok {
		t.Fatal("nil registry returned a provider")
	}
	if HasProvider(&registry, "") || HasProvider(&registry, "sprites") {
		t.Fatal("empty registry reported a registered provider")
	}
	if _, err := RequireProvider(&registry, ""); !errors.Is(err, ErrNoProvider) {
		t.Fatalf("expected ErrNoProvider for missing singleton, got %v", err)
	}
	if _, err := RequireProvider(&registry, "sprites"); !errors.Is(err, ErrNoProvider) || !strings.Contains(err.Error(), "sprites") {
		t.Fatalf("expected named ErrNoProvider mentioning slot 'sprites', got %v", err)
	}

	defaultProvider := namedFixtureProvider{providerName: "docker", idle: IdleOff}
	spritesProvider := namedFixtureProvider{providerName: "flyio-sprites", idle: IdleSuspend}
	flyProvider := namedFixtureProvider{providerName: "flyio", idle: IdleStop}

	if err := SetProvider(&registry, "", defaultProvider); err != nil {
		t.Fatalf("register default provider: %v", err)
	}
	// Named slots must NOT fall back to the singleton.
	if HasProvider(&registry, "sprites") {
		t.Fatal("named slot fell back to singleton provider")
	}
	if _, err := RequireProvider(&registry, "sprites"); !errors.Is(err, ErrNoProvider) {
		t.Fatalf("named require fell back to singleton: %v", err)
	}

	if err := SetProvider(&registry, "sprites", spritesProvider); err != nil {
		t.Fatalf("register sprites provider: %v", err)
	}
	if err := SetProvider(&registry, "fly", flyProvider); err != nil {
		t.Fatalf("register fly provider: %v", err)
	}

	gotDefault, err := RequireProvider(&registry, "")
	if err != nil || gotDefault.Name() != "docker" {
		t.Fatalf("singleton mismatch: got (%v, %v)", gotDefault, err)
	}
	gotSprites, err := RequireProvider(&registry, "sprites")
	if err != nil || gotSprites.Name() != "flyio-sprites" {
		t.Fatalf("sprites slot mismatch: got (%v, %v)", gotSprites, err)
	}
	gotFly, err := RequireProvider(&registry, "fly")
	if err != nil || gotFly.Name() != "flyio" {
		t.Fatalf("fly slot mismatch: got (%v, %v)", gotFly, err)
	}

	// Re-bonding one named slot leaves the singleton and sibling named slots intact.
	replaced := namedFixtureProvider{providerName: "flyio-v2", idle: IdleOff}
	if err := SetProvider(&registry, "fly", replaced); err != nil {
		t.Fatalf("replace fly slot: %v", err)
	}
	if got, _ := GetProvider(&registry, "fly"); got.Name() != "flyio-v2" {
		t.Fatalf("expected replaced fly slot, got %v", got)
	}
	if got, _ := GetProvider(&registry, "sprites"); got.Name() != "flyio-sprites" {
		t.Fatalf("sibling slot was disturbed: got %v", got)
	}
	if got, _ := GetProvider(&registry, ""); got.Name() != "docker" {
		t.Fatalf("singleton was disturbed: got %v", got)
	}

	// Multiple named providers without an explicit default must not resolve ambiguously for "".
	var namedOnly bond.Registry
	if err := SetProvider(&namedOnly, "sprites", spritesProvider); err != nil {
		t.Fatal(err)
	}
	if err := SetProvider(&namedOnly, "fly", flyProvider); err != nil {
		t.Fatal(err)
	}
	if HasProvider(&namedOnly, "") {
		t.Fatal("ambiguous named-only registry resolved a default provider")
	}
	if _, err := RequireProvider(&namedOnly, ""); !errors.Is(err, ErrNoProvider) {
		t.Fatalf("ambiguous default require did not return ErrNoProvider: %v", err)
	}

	// Verify IdlePolicyProvider interface satisfaction.
	policy, ok := gotSprites.(IdlePolicyProvider)
	if !ok || policy.DefaultIdleAction() != IdleSuspend {
		t.Fatalf("expected IdlePolicyProvider returning IdleSuspend, got ok=%v action=%v", ok, policy.DefaultIdleAction())
	}
}

func TestCreateIdleActionPortsAndActivateOptionsValidation(t *testing.T) {
	for _, action := range []IdleAction{IdleOff, IdleStop, IdleSuspend} {
		if !action.Valid() {
			t.Fatalf("expected %q to be valid", action)
		}
		valid := Create{
			ProjectID:        "proj-1",
			Region:           "iad",
			Image:            "node:22",
			IdleAction:       action,
			PublishPorts:     []int{3000, 5173},
			SelfDeliveredEnv: map[string]string{"DATABASE_URL": "postgres://db.flycast:5432/app"},
			Resources:        ResourceLimits{CPU: 2, CPUKind: CPUKindPerformance, MemoryMB: 1024},
		}
		if err := valid.ValidateStartup(); err != nil {
			t.Fatalf("valid Create with IdleAction=%q rejected: %v", action, err)
		}
	}

	if IdleAction("hibernate").Valid() {
		t.Fatal("invalid idle action reported valid")
	}
	for _, bad := range []Create{
		{IdleAction: "hibernate"},
		{PublishPorts: []int{0}},
		{PublishPorts: []int{65536}},
		{PublishPorts: []int{-1}},
		{Resources: ResourceLimits{CPUKind: "dedicated"}},
	} {
		if err := bad.ValidateStartup(); !errors.Is(err, ErrInput) {
			t.Fatalf("expected ErrInput for %+v, got %v", bad, err)
		}
	}

	if err := (ActivateOptions{Command: []string{"node", "server.js"}, IdleAction: IdleStop}).Validate(); err != nil {
		t.Fatalf("valid ActivateOptions rejected: %v", err)
	}
	for _, bad := range []ActivateOptions{
		{},
		{Command: []string{}},
		{Command: []string{" "}},
		{Command: []string{"node", "a\x00b"}},
		{Command: []string{"node"}, IdleAction: "invalid"},
	} {
		if err := bad.Validate(); !errors.Is(err, ErrInput) {
			t.Fatalf("expected ErrInput for ActivateOptions %+v, got %v", bad, err)
		}
	}

	// Verify optional capability interfaces compile cleanly with concrete types.
	var _ context.Context
	event := FileChangeEvent{Type: FileModify, Path: "/workspace/index.ts"}
	if event.Type != FileModify || event.Path != "/workspace/index.ts" {
		t.Fatalf("unexpected FileChangeEvent: %+v", event)
	}
	opts := DirectTransferOptions{MaxBytes: 1024, MaxArchiveBytes: 2048, AfterExtract: "chmod 644 /workspace/app"}
	if opts.MaxBytes != 1024 || opts.MaxArchiveBytes != 2048 {
		t.Fatalf("unexpected DirectTransferOptions: %+v", opts)
	}
}
