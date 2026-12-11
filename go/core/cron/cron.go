// Package cron defines named calendar schedules and their execution lifecycle.
package cron

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "cron"

type Status string

const (
	Active    Status = "active"
	Paused    Status = "paused"
	Completed Status = "completed"
	Failed    Status = "failed"
)

var (
	ErrNotFound = errors.New("cron: job not found")
	ErrClosed   = errors.New("cron: provider is closed")
	ErrComplete = errors.New("cron: job has reached its run limit")
	ErrBusy     = errors.New("cron: previous execution is still running")
	ErrUnbonded = errors.New("cron provider is not configured")
)

type Options struct {
	Timezone  string
	RunOnInit bool
	// MaxRuns is unlimited when zero.
	MaxRuns   int
	Start     time.Time
	End       time.Time
	NoOverlap bool
}

// Config supplies provider defaults for new schedules.
type Config struct{ Timezone string }

type Job struct {
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	Expression string    `json:"cron"`
	Status     Status    `json:"status"`
	LastRun    time.Time `json:"lastRun,omitzero"`
	NextRun    time.Time `json:"nextRun,omitzero"`
	RunCount   int       `json:"runCount"`
}

// Scheduler implements the scheduling and job lifecycle operations.
type Scheduler interface {
	Schedule(context.Context, string, string, func(context.Context) error, Options) (string, error)
	Cancel(string) error
	List() []Job
	Pause(string) error
	Resume(string) error
	RunNow(context.Context, string) error
}

// Provider is a scheduler that also releases its resources at shutdown.
type Provider interface {
	Scheduler
	Close(context.Context) error
}

func SetProvider(registry *bond.Registry, provider Scheduler) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Scheduler, error) {
	if registry != nil {
		if provider, ok := bond.Get[Scheduler](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func Schedule(ctx context.Context, registry *bond.Registry, name, expression string, handler func(context.Context) error, options Options) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.Schedule(ctx, name, expression, handler, options)
}

func Cancel(registry *bond.Registry, id string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Cancel(id)
}

func List(registry *bond.Registry) ([]Job, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.List(), nil
}

func Pause(registry *bond.Registry, id string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Pause(id)
}

func Resume(registry *bond.Registry, id string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Resume(id)
}

func RunNow(ctx context.Context, registry *bond.Registry, id string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.RunNow(ctx, id)
}

// Close shuts down the provider when it implements resource cleanup.
func Close(ctx context.Context, registry *bond.Registry) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	if closer, ok := provider.(Provider); ok {
		return closer.Close(ctx)
	}
	return nil
}
