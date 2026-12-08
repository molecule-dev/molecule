// Package monitoring defines application-scoped dependency health checks.
package monitoring

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "monitoring"

var ErrUnbonded = errors.New("monitoring provider is not configured")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetOptionalProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, ok := GetOptionalProvider(registry)
	if !ok {
		return nil, ErrUnbonded
	}
	return provider, nil
}

func HasProvider(registry *bond.Registry) bool {
	_, ok := GetOptionalProvider(registry)
	return ok
}

func RunAll(ctx context.Context, registry *bond.Registry) (Health, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Health{}, err
	}
	return provider.RunAll(ctx)
}

// GetLatest returns the committed snapshot and whether a run has produced one.
func GetLatest(registry *bond.Registry) (Health, bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Health{}, false, err
	}
	value, exists := provider.Latest()
	return value, exists, nil
}

type Status string

const (
	Operational Status = "operational"
	Degraded    Status = "degraded"
	Down        Status = "down"
)

type Result struct {
	Status    Status `json:"status"`
	LatencyMS *int64 `json:"latencyMs,omitempty"`
	Message   string `json:"message,omitempty"`
}

type Check struct {
	Name, Category string
	Run            func(context.Context) (Result, error)
}

type Entry struct {
	Status    Status `json:"status"`
	LatencyMS int64  `json:"latencyMs"`
	Message   string `json:"message,omitempty"`
	Name      string `json:"name"`
	Category  string `json:"category"`
	CheckedAt string `json:"checkedAt"`
}

type Health struct {
	Status    Status           `json:"status"`
	Checks    map[string]Entry `json:"checks"`
	Timestamp string           `json:"timestamp"`
}

type Provider interface {
	Register(Check) error
	Deregister(string) bool
	RunAll(context.Context) (Health, error)
	Latest() (Health, bool)
	Registered() []string
}
