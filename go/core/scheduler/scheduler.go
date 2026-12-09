// Package scheduler defines named interval tasks and optional shared run locks.
package scheduler

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "scheduler"

type Task struct {
	Name     string
	Interval time.Duration
	Run      func(context.Context) error
	Disabled bool
}

type Status struct {
	Name          string     `json:"name"`
	LastRunAt     *time.Time `json:"lastRunAt"`
	NextRunAt     *time.Time `json:"nextRunAt"`
	IsRunning     bool       `json:"isRunning"`
	LastError     *string    `json:"lastError"`
	DurationMS    *int64     `json:"durationMs"`
	TotalRuns     int64      `json:"totalRuns"`
	TotalFailures int64      `json:"totalFailures"`
	LastSuccessAt *time.Time `json:"lastSuccessAt"`
	Enabled       bool       `json:"enabled"`
}

// MarshalJSON preserves the portable scheduler status format and UTC milliseconds.
func (s Status) MarshalJSON() ([]byte, error) {
	type status Status
	return json.Marshal(struct {
		status
		LastRunAt     *string `json:"lastRunAt"`
		NextRunAt     *string `json:"nextRunAt"`
		LastSuccessAt *string `json:"lastSuccessAt"`
	}{
		status:        status(s),
		LastRunAt:     formatStatusTime(s.LastRunAt),
		NextRunAt:     formatStatusTime(s.NextRunAt),
		LastSuccessAt: formatStatusTime(s.LastSuccessAt),
	})
}

func formatStatusTime(value *time.Time) *string {
	if value == nil {
		return nil
	}
	formatted := value.UTC().Format("2006-01-02T15:04:05.000Z")
	return &formatted
}

type Provider interface {
	Schedule(Task) error
	Unschedule(string) bool
	Status(string) (Status, bool)
	Statuses() []Status
	Start()
	Stop()
}

// RunLock holds a shared lock while run executes and for an optional hold
// window after a successful run. A skipped run reports false without an error.
type RunLock interface {
	RunExclusive(ctx context.Context, name string, hold time.Duration, run func(context.Context) error) (bool, error)
}

var ErrUnbonded = errors.New("scheduler provider is not configured")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if provider, found := GetOptionalProvider(registry); found {
		return provider, nil
	}
	return nil, ErrUnbonded
}

func GetOptionalProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetOptionalProvider(registry)
	return found
}

func Schedule(registry *bond.Registry, task Task) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Schedule(task)
}

func Unschedule(registry *bond.Registry, name string) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.Unschedule(name), nil
}

func GetStatus(registry *bond.Registry, name string) (Status, bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Status{}, false, err
	}
	status, found := provider.Status(name)
	return status, found, nil
}

func GetAllStatuses(registry *bond.Registry) ([]Status, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Statuses(), nil
}

func Start(registry *bond.Registry) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	provider.Start()
	return nil
}

func Stop(registry *bond.Registry) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	provider.Stop()
	return nil
}
