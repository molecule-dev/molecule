package deployrollout

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixture string

func (f fixture) Name() string { return string(f) }

func (f fixture) Run(_ context.Context, options Options) (Outcome, error) {
	return Outcome{Status: Completed, Upstreams: options.Current}, nil
}

func (f fixture) RunInPlace(_ context.Context, options InPlaceOptions) (InPlaceOutcome, error) {
	return InPlaceOutcome{Instances: options.Machines}, nil
}

func TestRolloutTypedRegistryAndErrors(t *testing.T) {
	ctx := context.Background()
	registry := new(bond.Registry)
	if _, err := Run(ctx, registry, Options{}); !errors.Is(err, ErrNoProvider) || HasProvider(registry) {
		t.Fatalf("unconfigured rollout provider: %v", err)
	}
	if _, err := RunInPlace(ctx, nil, InPlaceOptions{}); !errors.Is(err, ErrNoProvider) {
		t.Fatalf("missing registry: %v", err)
	}
	if err := SetProvider(registry, fixture("first")); err != nil {
		t.Fatal(err)
	}
	if err := SetProvider(registry, fixture("second")); err != nil {
		t.Fatal(err)
	}
	provider, err := GetProvider(registry)
	if err != nil || !HasProvider(registry) || provider.Name() != "second" {
		t.Fatalf("replacement not retained: %v", err)
	}
	machines := []Instance{{ID: "go-primary"}}
	grow, err := Run(ctx, registry, Options{Current: machines})
	if err != nil || grow.Status != Completed || len(grow.Upstreams) != 1 || grow.Upstreams[0] != machines[0] {
		t.Fatalf("grow dispatch: %+v %v", grow, err)
	}
	inPlace, err := RunInPlace(ctx, registry, InPlaceOptions{Machines: machines})
	if err != nil || len(inPlace.Instances) != 1 || inPlace.Instances[0] != machines[0] {
		t.Fatalf("in-place dispatch: %+v %v", inPlace, err)
	}
	aborted := &AbortError{Step: Capacity, FailedID: "go-primary", Cause: ErrInput}
	if aborted.Key() != AbortErrorKey || !errors.Is(aborted, ErrAborted) || !errors.Is(aborted, ErrInput) {
		t.Fatalf("abort metadata: %v", aborted)
	}
}
