package versioned

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// RegisterLifecycle installs a non-critical probe and an ordered cleanup hook.
func RegisterLifecycle(lifecycle processlifecycle.CacheRegistrar, provider cache.Provider, description string) (func(), error) {
	if lifecycle == nil || provider == nil {
		return nil, errors.New("cache: lifecycle registrar and provider are required")
	}
	critical := false
	readiness, err := lifecycle.RegisterReadinessCheck(processlifecycle.Check{
		Name: "cache", Critical: &critical, Timeout: time.Second, Description: description,
		Run: func(ctx context.Context) processlifecycle.CheckResult {
			if err := provider.Ping(ctx); err != nil {
				return processlifecycle.CheckResult{Detail: "Cache readiness probe failed"}
			}
			return processlifecycle.CheckResult{OK: true}
		},
	})
	if err != nil {
		return nil, err
	}
	shutdown, err := lifecycle.RegisterShutdownHook(processlifecycle.ShutdownHook{
		Name: "cache", Order: 20, Timeout: 5 * time.Second,
		Run: func(context.Context) error { return provider.Close() },
	})
	if err != nil {
		readiness()
		return nil, err
	}
	return func() {
		shutdown()
		readiness()
	}, nil
}
