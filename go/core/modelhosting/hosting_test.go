package modelhosting

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestModelHostingBoundsAndPrivateAccess(t *testing.T) {
	capabilities := Capabilities{Accelerators: []string{"cpu", "gpu"}, ScaleToZero: true, IdleTimeoutRange: [2]int{0, 60}}
	ready := Spec{Name: "go-model", Image: "example.com/go/model:v1", Port: 8080, HealthPath: "/health",
		Accelerator: Accelerator{Kind: CPU}, Access: Private, ServerEnforcesAuth: true,
		Scaling: Scaling{MinInstances: 0, MaxInstances: 1, IdleTimeoutSeconds: 30}}
	if err := AssertDeployable(ready, capabilities); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Spec){
		func(s *Spec) { s.Name = "Go-Wrong" }, func(s *Spec) { s.Port = 65536 },
		func(s *Spec) { s.HealthPath = "//go-external.invalid/private" }, func(s *Spec) { s.HealthPath = "/%2fgo-external.invalid/private" },
		func(s *Spec) { s.Access = "" }, func(s *Spec) { s.ServerEnforcesAuth = false },
		func(s *Spec) { s.Scaling.MaxInstances = 0 }, func(s *Spec) { s.Scaling.IdleTimeoutSeconds = 61 },
		func(s *Spec) { s.Accelerator = Accelerator{Kind: GPU, MinVRAMGB: 0} }, func(s *Spec) {
			s.Env = map[string]string{"TOKEN": "go-public"}
			s.SecretEnv = map[string]string{"TOKEN": "go-private-fixture"}
		},
	} {
		invalid := ready
		change(&invalid)
		if err := AssertDeployable(invalid, capabilities); !errors.Is(err, ErrSpec) || strings.Contains(err.Error(), "go-private-fixture") {
			t.Fatal("invalid or unprotected endpoint passed validation, or exposed a secret in an error")
		}
	}
	capabilities.ScaleToZero = false
	if err := AssertDeployable(ready, capabilities); !errors.Is(err, ErrUnsupported) {
		t.Fatal("scale-to-zero request passed a provider without scale-to-zero")
	}
}

type pretend string

func (p pretend) Name() string                                                { return string(p) }
func (pretend) Capabilities() Capabilities                                    { return Capabilities{} }
func (pretend) Deploy(context.Context, Spec, DeployOptions) (Endpoint, error) { return Endpoint{}, nil }
func (pretend) Get(context.Context, string) (*Endpoint, error)                { return nil, nil }
func (pretend) List(context.Context) ([]Endpoint, error)                      { return []Endpoint{}, nil }
func (pretend) Scale(context.Context, string, Scaling) (Endpoint, error)      { return Endpoint{}, nil }
func (pretend) Remove(context.Context, string) error                          { return nil }
func (pretend) AuthHeaders(context.Context, string) (http.Header, error)      { return http.Header{}, nil }

func TestNamedModelHostingBonds(t *testing.T) {
	registry := new(bond.Registry)
	if _, err := RequireProvider(registry, ""); !errors.Is(err, ErrNoProvider) {
		t.Fatal("unwired model hosting did not fail closed")
	}
	if err := SetProvider(registry, "go-first", pretend("first")); err != nil {
		t.Fatal(err)
	}
	if err := SetProvider(registry, "go-second", pretend("second")); err != nil {
		t.Fatal(err)
	}
	provider, err := RequireProvider(registry, "")
	if err != nil || provider.Name() != "first" {
		t.Fatal("first declared provider did not become the default")
	}
	if err := SetProvider(registry, "", pretend("explicit")); err != nil {
		t.Fatal(err)
	}
	provider, err = RequireProvider(registry, "")
	if err != nil || provider.Name() != "explicit" || !HasProvider(registry, "go-second") {
		t.Fatal("explicit default or named provider was lost")
	}
	snapshot, err := GetAllProviders(registry)
	if err != nil || len(snapshot) != 2 {
		t.Fatal("named snapshot did not expose both providers")
	}
	delete(snapshot, "go-first")
	if !HasProvider(registry, "go-first") {
		t.Fatal("altering a snapshot mutated the application registry")
	}
}
