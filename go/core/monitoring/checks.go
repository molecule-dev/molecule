package monitoring

import (
	"bytes"
	"context"
	"errors"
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
		provider, ok := bond.Get[database.Pool](registry, database.Category)
		if !ok {
			return Result{Status: Down, Message: "Database bond not configured."}, nil
		}
		if _, err := provider.Query(ctx, "SELECT 1"); err != nil {
			return Result{Status: Down, Message: "Database probe failed."}, nil
		}
		return Result{Status: Operational}, nil
	})
}

func Cache(registry *bond.Registry, name, category string) Check {
	return Custom(defaultText(name, "cache"), defaultText(category, "infrastructure"), func(ctx context.Context) (Result, error) {
		provider, ok := bond.Get[cache.Provider](registry, cache.Category)
		if !ok {
			return Result{Status: Down, Message: "Cache bond not configured."}, nil
		}
		key := "molecule-health-" + uuid.New()
		sentinel := []byte("1")
		if err := provider.Set(ctx, key, sentinel, cache.Options{TTL: 5 * time.Second}); err != nil {
			return Result{Status: Down, Message: "Cache probe could not write."}, nil
		}
		value, found, readErr := provider.Get(ctx, key)
		deleted, deleteErr := provider.Delete(ctx, key)
		if readErr != nil || deleteErr != nil || !found || !deleted || !bytes.Equal(value, sentinel) {
			return Result{Status: Down, Message: "Cache probe round trip failed."}, nil
		}
		return Result{Status: Operational}, nil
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
	if spec.DegradedLatencyMS == nil {
		value := 30_000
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
		return result, nil
	}), nil
}

func Bond(registry *bond.Registry, category, name, group string) Check {
	return Custom(defaultText(name, "bond:"+category), defaultText(group, "bonds"), func(context.Context) (Result, error) {
		if _, exists := bond.Get[any](registry, category); !exists {
			return Result{Status: Down, Message: "Bond is not registered."}, nil
		}
		return Result{Status: Operational}, nil
	})
}

func Custom(name, category string, run func(context.Context) (Result, error)) Check {
	return Check{Name: name, Category: category, Run: run}
}

func defaultText(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}
