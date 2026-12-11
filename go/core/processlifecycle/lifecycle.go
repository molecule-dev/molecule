// Package processlifecycle describes readiness, liveness, and graceful shutdown.
package processlifecycle

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "process-lifecycle"

var ErrUnbonded = errors.New("process lifecycle provider is not configured")

type State string

const (
	Starting State = "starting"
	Ready    State = "ready"
	Draining State = "draining"
	Stopped  State = "stopped"
)

type CheckResult struct {
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

type Check struct {
	Name        string
	Run         func(context.Context) CheckResult
	Timeout     time.Duration
	Critical    *bool
	Description string
}

type CheckReport struct {
	Name       string `json:"name"`
	OK         bool   `json:"ok"`
	Critical   bool   `json:"critical"`
	DurationMS int64  `json:"durationMs"`
	Detail     string `json:"detail,omitempty"`
	TimedOut   bool   `json:"timedOut,omitempty"`
}

type WarmupStep struct {
	Name    string
	Run     func(context.Context) error
	Timeout time.Duration
}

type DrainHook struct {
	Name    string
	Run     func(context.Context, string) error
	Order   int
	Timeout time.Duration
}

type ShutdownHook struct {
	Name    string
	Run     func(context.Context) error
	Order   int
	Timeout time.Duration
}

type StepReport struct {
	Name       string `json:"name"`
	OK         bool   `json:"ok"`
	DurationMS int64  `json:"durationMs"`
	Error      string `json:"error,omitempty"`
	TimedOut   bool   `json:"timedOut,omitempty"`
}

type WarmupReport struct {
	OK         bool         `json:"ok"`
	DurationMS int64        `json:"durationMs"`
	Steps      []StepReport `json:"steps"`
}

type ReadinessReport struct {
	Ready            bool          `json:"ready"`
	State            State         `json:"state"`
	Draining         bool          `json:"draining"`
	Warm             bool          `json:"warm"`
	InFlightRequests int           `json:"inFlightRequests"`
	Checks           []CheckReport `json:"checks"`
}

type LivenessReport struct {
	Live     bool          `json:"live"`
	State    State         `json:"state"`
	UptimeMS int64         `json:"uptimeMs"`
	Checks   []CheckReport `json:"checks"`
}

type ShutdownReport struct {
	State           State        `json:"state"`
	Reason          string       `json:"reason,omitempty"`
	DurationMS      int64        `json:"durationMs"`
	InFlightAtStart int          `json:"inFlightAtStart"`
	Hooks           []StepReport `json:"hooks"`
}

// CacheRegistrar is the subset used by caches to register their optional lifecycle hooks.
type CacheRegistrar interface {
	RegisterReadinessCheck(Check) (func(), error)
	RegisterShutdownHook(ShutdownHook) (func(), error)
}

type Provider interface {
	CacheRegistrar
	State() State
	MarkReady()
	IsDraining() bool
	StartDraining(reason string)
	BeginRequest() func()
	InFlightRequests() int
	WaitForRequestsToDrain(context.Context) bool
	RegisterLivenessCheck(Check) (func(), error)
	RegisterWarmupStep(WarmupStep) (func(), error)
	RegisterDrainHook(DrainHook) (func(), error)
	RunWarmup(context.Context) (WarmupReport, error)
	IsWarm() bool
	RunDrainHooks(context.Context, string) ([]StepReport, error)
	RunShutdownHooks(context.Context, string) (ShutdownReport, error)
	IsReady(context.Context) ReadinessReport
	IsLive(context.Context) LivenessReport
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
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}
