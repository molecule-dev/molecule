package nethttp

import (
	"fmt"
	"math"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// ShutdownTimings holds the resolved traffic handoff and drain bounds.
type ShutdownTimings struct {
	FlipWait     time.Duration
	DrainTimeout time.Duration
	Warning      string
}

// ResolveShutdownTimings resolves explicit options, the configured bond, and
// environment settings. The warning is emitted once before serving traffic.
func ResolveShutdownTimings(options ServeOptions) ShutdownTimings {
	interval, declared := options.ProbeInterval, options.ProbeInterval > 0
	if !declared {
		interval, declared = readDuration(options.Settings, "LB_HEALTHCHECK_INTERVAL_MS", time.Hour)
	}
	timeout := options.ProbeTimeout
	if timeout == 0 {
		timeout, _ = readDuration(options.Settings, "LB_HEALTHCHECK_TIMEOUT_MS", time.Hour)
	}
	derived := FlipWindow(interval, timeout)
	if declared && interval == 0 {
		derived = timeout + 2*time.Second
	}
	flip, explicit := readDuration(options.Settings, "SHUTDOWN_LB_FLIP_WAIT_MS", time.Duration(math.MaxInt64))
	switch {
	case options.FlipWait != nil:
		flip = *options.FlipWait
	case explicit:
	case declared:
		flip = derived
	case options.Production || os.Getenv("NODE_ENV") == "production":
		flip = 5 * time.Second
	}
	drain := options.DrainTimeout
	if drain == 0 {
		var found bool
		drain, found = readDuration(options.Settings, "SHUTDOWN_TIMEOUT_MS", time.Duration(math.MaxInt64))
		if !found {
			drain = 25 * time.Second
		}
	}
	result := ShutdownTimings{FlipWait: flip, DrainTimeout: drain}
	if declared && flip < 2*interval+timeout {
		result.Warning = fmt.Sprintf("Load-balancer health check mismatch. Its %dms interval and %dms timeout require a shutdown flip window of at least %dms. The configured window is %dms. Set SHUTDOWN_LB_FLIP_WAIT_MS to %d.",
			interval.Milliseconds(), timeout.Milliseconds(), (2*interval + timeout).Milliseconds(), flip.Milliseconds(), derived.Milliseconds())
	}
	return result
}

func readDuration(provider config.Provider, key string, maximum time.Duration) (time.Duration, bool) {
	if provider != nil {
		if value, found := configuredValue(provider, key); found {
			if duration, valid := parseDuration(value, maximum); valid {
				return duration, true
			}
		}
	}
	return parseDuration(os.Getenv(key), maximum)
}

func configuredValue(provider config.Provider, key string) (value string, found bool) {
	defer func() {
		if recover() != nil {
			value, found = "", false
		}
	}()
	return provider.Lookup(key)
}

func parseDuration(raw string, maximum time.Duration) (time.Duration, bool) {
	if strings.TrimFunc(raw, validation.JavaScriptWhitespace) == "" {
		return 0, false
	}
	nanoseconds := validation.QueryNumber(raw) * float64(time.Millisecond)
	if math.IsNaN(nanoseconds) || nanoseconds < 0 || nanoseconds > float64(maximum) || nanoseconds >= float64(math.MaxInt64) {
		return 0, false
	}
	return time.Duration(nanoseconds), true
}
