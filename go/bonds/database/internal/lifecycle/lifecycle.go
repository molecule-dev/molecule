// Package lifecycle wires the shared database readiness and shutdown contracts.
package lifecycle

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// Register installs app-scoped hooks for an already opened database pool.
func Register(bindings *processlifecycle.Bindings, pool database.Pool, description string) (func(), error) {
	if bindings == nil {
		return nil, errors.New("database: lifecycle bindings are required")
	}
	critical := true
	removeCheck, err := bindings.RegisterReadinessCheck(processlifecycle.Check{
		Name:        "database",
		Description: description,
		Critical:    &critical,
		Timeout:     2 * time.Second,
		Run: func(ctx context.Context) processlifecycle.CheckResult {
			_, err := pool.Query(ctx, "SELECT 1")
			return processlifecycle.CheckResult{OK: err == nil}
		},
	})
	if err != nil {
		return nil, err
	}
	removeHook, err := bindings.RegisterShutdownHook(processlifecycle.ShutdownHook{
		Name:    "database-pool",
		Order:   40,
		Timeout: 10 * time.Second,
		Run:     func(context.Context) error { return pool.Close() },
	})
	if err != nil {
		removeCheck()
		return nil, err
	}
	return func() {
		removeHook()
		removeCheck()
	}, nil
}
