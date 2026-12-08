package monitoring

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func Database(registry *bond.Registry, name, category string) Check {
	return Custom(defaultText(name, "database"), defaultText(category, "infrastructure"), func(ctx context.Context) (Result, error) {
		if registry == nil {
			return Result{Status: Down, Message: "Database bond not configured."}, nil
		}
		provider, ok := bond.Get[database.Pool](registry, database.Category)
		if !ok {
			if _, registered := bond.Get[any](registry, database.Category); registered {
				return Result{Status: Down, Message: "Database pool unavailable."}, nil
			}
			return Result{Status: Down, Message: "Database bond not configured."}, nil
		}
		start := time.Now()
		_, err := provider.Query(ctx, "SELECT 1")
		latency := time.Since(start).Milliseconds()
		if err != nil {
			return Result{Status: Down, LatencyMS: &latency, Message: "Database probe failed."}, nil
		}
		return Result{Status: Operational, LatencyMS: &latency}, nil
	})
}

func Cache(registry *bond.Registry, name, category string) Check {
	return Custom(defaultText(name, "cache"), defaultText(category, "infrastructure"), func(ctx context.Context) (Result, error) {
		if registry == nil {
			return Result{Status: Down, Message: "Cache bond not configured."}, nil
		}
		provider, ok := bond.Get[cache.Provider](registry, cache.Category)
		if !ok {
			if _, registered := bond.Get[any](registry, cache.Category); registered {
				return Result{Status: Down, Message: "Cache provider unavailable."}, nil
			}
			return Result{Status: Down, Message: "Cache bond not configured."}, nil
		}
		key := "molecule-health-" + uuid.New()
		sentinel := []byte("1")
		start := time.Now()
		if err := provider.Set(ctx, key, sentinel, cache.Options{TTL: 5 * time.Second}); err != nil {
			latency := time.Since(start).Milliseconds()
			return Result{Status: Down, LatencyMS: &latency, Message: "Cache probe could not write."}, nil
		}
		value, found, readErr := provider.Get(ctx, key)
		deleted, deleteErr := provider.Delete(ctx, key)
		latency := time.Since(start).Milliseconds()
		if readErr != nil || deleteErr != nil || !found || !deleted || !bytes.Equal(value, sentinel) {
			return Result{Status: Down, LatencyMS: &latency, Message: "Cache probe round trip failed."}, nil
		}
		return Result{Status: Operational, LatencyMS: &latency}, nil
	})
}

func HTTP(provider uptime.Provider, name, category string, spec uptime.Spec) (Check, error) {
	if provider == nil {
		return Check{}, errors.New("monitoring: HTTP check requires an uptime provider")
	}
	if spec.TimeoutMS == nil {
		value := 5000
		spec.TimeoutMS = &value
	}
	configuredThreshold := spec.DegradedLatencyMS != nil && *spec.DegradedLatencyMS > 0
	if spec.DegradedLatencyMS == nil || *spec.DegradedLatencyMS == 0 {
		value := uptime.MaxDegradedLatencyMS
		spec.DegradedLatencyMS = &value
	}
	normalized, err := uptime.Normalize(spec)
	if err != nil {
		return Check{}, err
	}
	target, _ := uptime.Target(normalized.URL)
	spec.ExpectStatus, spec.ExpectText = normalized.ExpectStatus, normalized.ExpectText
	spec.TimeoutMS, spec.DegradedLatencyMS = &normalized.TimeoutMS, &normalized.DegradedLatencyMS
	return Custom(defaultText(name, target.Hostname()), defaultText(category, "external"), func(ctx context.Context) (Result, error) {
		probe, err := provider.Probe(ctx, spec)
		if err != nil {
			return Result{}, err
		}
		result := Result{Status: Status(probe.Status), Message: probe.Message}
		if probe.LatencyMS != nil {
			latency := int64(*probe.LatencyMS)
			result.LatencyMS = &latency
		}
		if probe.HTTPStatus != nil {
			code := *probe.HTTPStatus
			acceptable := code >= 200 && code < 300
			if spec.ExpectStatus != nil {
				acceptable = code == *spec.ExpectStatus
			}
			if !acceptable {
				result.Status, result.Message = Down, fmt.Sprintf("HTTP %d response.", code)
			} else if configuredThreshold && result.Status == Degraded && probe.LatencyMS != nil {
				result.Message = fmt.Sprintf("Response time %dms exceeded threshold %dms.", *probe.LatencyMS, *spec.DegradedLatencyMS)
			}
		}
		return result, nil
	}), nil
}

func Bond(registry *bond.Registry, category, name, group string) Check {
	return Custom(defaultText(name, "bond:"+category), defaultText(group, "bonds"), func(context.Context) (Result, error) {
		if registry != nil {
			if _, exists := bond.Get[any](registry, category); exists {
				return Result{Status: Operational}, nil
			}
		}
		return Result{Status: Down, Message: fmt.Sprintf("Bond '%s' is not registered.", category)}, nil
	})
}

func Custom(name, category string, run func(context.Context) (Result, error)) Check {
	return Check{Name: name, Category: defaultText(category, "custom"), Run: run}
}

func defaultText(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}
