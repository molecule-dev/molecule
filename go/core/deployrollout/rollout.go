// Package deployrollout defines the contracts for rolling deployments.
package deployrollout

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "deploy-rollout"
const AbortErrorKey = "deploy-rollout.error.aborted"

var (
	ErrNoProvider  = errors.New("deploy rollout: provider is not configured")
	ErrInput       = errors.New("deploy rollout: invalid options")
	ErrAborted     = errors.New("deploy rollout: aborted")
	ErrUnsupported = errors.New("deploy rollout: topology is unsupported")
)

type Instance struct {
	ID          string
	UpstreamURL string
}

type ReplacementProvider interface {
	Create(context.Context, int) (Instance, error)
	WaitReady(context.Context, Instance, time.Duration) (bool, error)
	Join(context.Context, Instance) error
	Leave(context.Context, Instance) error
	Drain(context.Context, Instance, time.Duration) error
	Destroy(context.Context, Instance) error
}

type Lister interface {
	List(context.Context) ([]Instance, error)
}
type ServingProbe interface {
	IsServing(context.Context, Instance) (bool, error)
}

type InPlaceProvider interface {
	Lister
	ServingProbe
	Replace(context.Context, Instance) error
	Restore(context.Context, Instance) error
}

type Rollback string

const (
	Reverse Rollback = "reverse"
	None    Rollback = "none"
)

type Policy struct {
	Replicas         int
	MinHealthy       int
	MaxUnavailable   *int
	Soak             time.Duration
	SoakProbe        time.Duration
	SoakGrace        time.Duration
	Drain            *time.Duration
	ReadinessTimeout time.Duration
	Rollback         Rollback
	DisableResume    bool
}

type Step string

const (
	Create   Step = "create"
	Ready    Step = "ready"
	Join     Step = "join"
	Leave    Step = "leave"
	Drain    Step = "drain"
	Destroy  Step = "destroy"
	Replace  Step = "replace"
	Restore  Step = "restore"
	Capacity Step = "capacity"
	Canceled Step = "cancelled"
)

type Failure struct {
	Instance Instance
	Step     Step
	Err      error
}

type Status string

const (
	Completed Status = "completed"
	Aborted   Status = "aborted"
)

type Outcome struct {
	Status           Status
	Created          []Instance
	Upstreams        []Instance
	Retired          []Instance
	Failures         []Failure
	RolledBack       []string
	RollbackFailures []Failure
}

type InPlaceOutcome struct {
	Applied   []string
	Instances []Instance
}

type Hooks struct {
	Progress   func(string)
	IsCanceled func(context.Context) (bool, error)
	Now        func() time.Time
	Sleep      func(context.Context, time.Duration) error
}

type Options struct {
	Provider       ReplacementProvider
	Current        []Instance
	PrimaryServing bool
	Policy         Policy
	Hooks          Hooks
}

type InPlaceOptions struct {
	Machines     []Instance
	Provider     InPlaceProvider
	Apply        func(context.Context, Instance) error
	Rollback     func(context.Context, Instance) error
	ProbeServing func(context.Context, string) (bool, error)
	Policy       Policy
	Between      time.Duration
	Hooks        Hooks
}

type AbortError struct {
	Step             Step
	FailedID         string
	RolledBack       []string
	RollbackFailures []Failure
	Outcome          *Outcome
	Cause            error
}

func (e *AbortError) Error() string {
	if e.FailedID != "" {
		return fmt.Sprintf("%s during %s for instance %q", ErrAborted, e.Step, e.FailedID)
	}
	return fmt.Sprintf("%s during %s", ErrAborted, e.Step)
}
func (e *AbortError) Unwrap() []error {
	if e.Cause == nil {
		return []error{ErrAborted}
	}
	return []error{ErrAborted, e.Cause}
}
func (*AbortError) Key() string { return AbortErrorKey }

type Provider interface {
	Name() string
	Run(context.Context, Options) (Outcome, error)
	RunInPlace(context.Context, InPlaceOptions) (InPlaceOutcome, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}
func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrNoProvider
}
func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}
func Run(ctx context.Context, registry *bond.Registry, options Options) (Outcome, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Outcome{}, err
	}
	return provider.Run(ctx, options)
}
func RunInPlace(ctx context.Context, registry *bond.Registry, options InPlaceOptions) (InPlaceOutcome, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return InPlaceOutcome{}, err
	}
	return provider.RunInPlace(ctx, options)
}
