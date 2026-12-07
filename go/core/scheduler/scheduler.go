// Package scheduler defines named interval tasks and optional shared run locks.
package scheduler

import (
	"context"
	"time"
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
