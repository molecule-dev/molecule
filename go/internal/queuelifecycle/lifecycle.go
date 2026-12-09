// Package queuelifecycle registers standard process hooks for queue providers.
package queuelifecycle

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// Register reports queue readiness as noncritical and closes it before storage.
func Register(bindings *processlifecycle.Bindings, description string, ping func(context.Context) error, close func() error) (func(), error) {
	if bindings == nil {
		return nil, errors.New("queue: lifecycle bindings are required")
	}
	critical := false
	releaseCheck, err := bindings.RegisterReadinessCheck(processlifecycle.Check{
		Name: "queue", Critical: &critical, Timeout: time.Second, Description: description,
		Run: func(ctx context.Context) processlifecycle.CheckResult {
			return processlifecycle.CheckResult{OK: ping(ctx) == nil}
		},
	})
	if err != nil {
		return nil, err
	}
	releaseHook, err := bindings.RegisterShutdownHook(processlifecycle.ShutdownHook{
		Name: "queue", Order: 10, Timeout: 10 * time.Second,
		Run: func(context.Context) error { return close() },
	})
	if err != nil {
		releaseCheck()
		return nil, err
	}
	return func() {
		releaseHook()
		releaseCheck()
	}, nil
}
