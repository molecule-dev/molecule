// Package notifications sends operational notifications to named channels.
package notifications

import (
	"context"
	"errors"
	"maps"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "notifications"

type Notification struct {
	Subject  string         `json:"subject"`
	Body     string         `json:"body"`
	Metadata map[string]any `json:"metadata,omitzero"`
}

type Result struct {
	Success bool   `json:"success"`
	Error   string `json:"error,omitempty"`
	Channel string `json:"channel,omitempty"`
	SentAt  string `json:"sentAt,omitempty"`
}

type Provider interface {
	Name() string
	Send(context.Context, Notification) Result
}

// SetProvider installs or replaces the named notification channel.
func SetProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamed(registry, Category, name, provider)
}

// GetProvider resolves one named notification channel.
func GetProvider(registry *bond.Registry, name string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.GetNamed[Provider](registry, Category, name)
}

// GetAllProviders returns a snapshot of named channels.
func GetAllProviders(registry *bond.Registry) (map[string]Provider, error) {
	if registry == nil {
		return map[string]Provider{}, nil
	}
	return bond.Named[Provider](registry, Category)
}

// HasProvider reports whether any named channel is available.
func HasProvider(registry *bond.Registry) bool {
	providers, err := GetAllProviders(registry)
	return err == nil && len(providers) > 0
}

// NotifyAll starts each named channel independently and returns the results
// in registration order. A channel can fail without blocking the others from
// being attempted. Delivery implementations are responsible for honoring ctx.
func NotifyAll(ctx context.Context, registry *bond.Registry, notice Notification, log logger.Logger) ([]Result, error) {
	if registry == nil {
		return nil, errors.New("notifications: registry is required")
	}
	channels, err := bond.NamedList[Provider](registry, Category)
	if err != nil {
		return nil, err
	}
	results := make([]Result, len(channels))
	if len(channels) == 0 && log != nil {
		log.Log(ctx, logger.Warn, "no notification providers configured")
	}
	sentAt := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	var sends sync.WaitGroup
	for i, entry := range channels {
		sends.Go(func() {
			snapshot := notice
			snapshot.Metadata = maps.Clone(notice.Metadata)
			result := send(ctx, entry.Provider, snapshot)
			result.Channel, result.SentAt = entry.Name, sentAt
			results[i] = result
		})
	}
	sends.Wait()
	if log != nil {
		for _, result := range results {
			if !result.Success {
				log.Log(ctx, logger.Warn, "notification channel delivery failed", logger.Field{Key: "channel", Value: result.Channel})
			}
		}
	}
	return results, nil
}

func send(ctx context.Context, provider Provider, notice Notification) (result Result) {
	defer func() {
		if recover() != nil {
			result = Result{Error: "Notification channel failed."}
		}
	}()
	return provider.Send(ctx, notice)
}
