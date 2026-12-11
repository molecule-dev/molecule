package uploads

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// RegisterLifecycle reports optional storage availability and closes the
// provider during ordered shutdown. The returned function removes both hooks.
func RegisterLifecycle(bindings *processlifecycle.Bindings, provider Provider) (func(), error) {
	if bindings == nil || provider == nil {
		return nil, ErrProvider
	}
	critical := false
	removeCheck, err := bindings.RegisterReadinessCheck(processlifecycle.Check{
		Name: "storage", Description: "Upload storage responds", Critical: &critical, Timeout: 2 * time.Second,
		Run: func(ctx context.Context) processlifecycle.CheckResult {
			if provider.Ping(ctx) != nil {
				return processlifecycle.CheckResult{Detail: "Upload storage is unavailable"}
			}
			return processlifecycle.CheckResult{OK: true}
		},
	})
	if err != nil {
		return nil, err
	}
	removeHook, err := bindings.RegisterShutdownHook(processlifecycle.ShutdownHook{
		Name: "storage", Order: 30, Timeout: 5 * time.Second,
		Run: func(context.Context) error { return provider.Close() },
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
