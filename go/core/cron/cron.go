// Package cron defines named calendar schedules and their execution lifecycle.
package cron

import (
	"context"
	"errors"
	"time"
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

type Job struct {
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	Expression string    `json:"cron"`
	Status     Status    `json:"status"`
	LastRun    time.Time `json:"lastRun,omitzero"`
	NextRun    time.Time `json:"nextRun,omitzero"`
	RunCount   int       `json:"runCount"`
}

type Provider interface {
	Schedule(context.Context, string, string, func(context.Context) error, Options) (string, error)
	Cancel(string) error
	List() []Job
	Pause(string) error
	Resume(string) error
	RunNow(context.Context, string) error
	Close(context.Context) error
}
