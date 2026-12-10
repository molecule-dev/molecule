package codesandbox

import (
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestStartupPreservesArgvAndRejectsUnsafeRestartOptions(t *testing.T) {
	valid := Create{Command: []string{"/bin/sleep", "60"}, RestartPolicy: RestartOnFailure}
	if err := valid.ValidateStartup(); err != nil {
		t.Fatal("valid argv and restart policy were rejected")
	}
	for _, input := range []Create{
		{Command: []string{}},
		{Command: []string{" ", "60"}},
		{Command: []string{"/bin/sleep", strings.Repeat("a", 32769)}},
		{Command: []string{"/bin/sleep", "go\x00fixture"}},
		{RestartPolicy: RestartAlways},
		{RestartPolicy: "go-unknown"},
		{Command: valid.Command, RestartPolicy: RestartOnFailure, Ephemeral: true},
	} {
		if err := input.ValidateStartup(); !errors.Is(err, ErrInput) {
			t.Fatal("startup accepted malformed argv or a contradictory restart policy")
		}
	}
}

func TestQueryMatchesOnlyRequestedSandboxMetadata(t *testing.T) {
	descriptor := Descriptor{ProjectID: "go-project", Status: Sleeping, Labels: map[string]string{"purpose": "go-fixture", "explicit": ""}}
	query := Query{ProjectID: "go-project", Statuses: []Status{Running, Sleeping}, Labels: map[string]string{"purpose": "go-fixture", "explicit": ""}}
	if err := query.Validate(); err != nil || !query.Matches(descriptor) {
		t.Fatal("matching project, state, and labels did not select the descriptor")
	}
	query.Status = Running
	if query.Matches(descriptor) {
		t.Fatal("a constrained single status did not narrow the allowed status set")
	}
	query.Status = ""
	query.Labels["absent"] = ""
	if query.Matches(descriptor) {
		t.Fatal("an absent label matched an explicitly empty label")
	}
	if err := (Query{Statuses: []Status{"go-unknown"}}).Validate(); err != ErrInput {
		t.Fatal("the query accepted an unknown lifecycle state")
	}
	if (Query{Statuses: []Status{}}).Matches(descriptor) || !(Query{}).Matches(descriptor) {
		t.Fatal("an empty set of states did not differ from an omitted filter")
	}
}

type fixtureProvider struct{ Provider }

type fixtureHost struct {
	fixtureProvider
	capabilities HostingCapabilities
}

func (fixtureProvider) Name() string { return "go-sandbox-fixture" }

func (provider fixtureHost) HostingCapabilities() HostingCapabilities { return provider.capabilities }

func TestRequireHostingProvider(t *testing.T) {
	var registry bond.Registry
	if _, err := RequireHostingProvider(&registry, "go-default"); !errors.Is(err, ErrNoProvider) {
		t.Fatal("unbound hosting category did not return a configuration error")
	}
	for name, provider := range map[string]Provider{
		"go-undeclared": fixtureProvider{},
		"go-private":    fixtureHost{capabilities: HostingCapabilities{LongLived: true}},
		"go-temporary":  fixtureHost{capabilities: HostingCapabilities{Routable: true}},
		"go-public":     fixtureHost{capabilities: HostingCapabilities{LongLived: true, Routable: true}},
	} {
		if err := SetProvider(&registry, name, provider); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"go-undeclared", "go-private", "go-temporary"} {
		if _, err := RequireHostingProvider(&registry, name); !errors.Is(err, ErrUnsupported) {
			t.Fatal("provider without both infrastructure guarantees was accepted")
		}
	}
	if provider, err := RequireHostingProvider(&registry, "go-public"); err != nil || provider == nil {
		t.Fatal("the provider's explicit public hosting guarantees were lost")
	}
}
