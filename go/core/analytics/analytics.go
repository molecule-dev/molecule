// Package analytics defines the application-scoped analytics contract.
package analytics

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "analytics"

var (
	ErrUnbonded         = errors.New("analytics provider is not configured")
	ErrGroupUnsupported = errors.New("analytics: provider does not support groups")
)

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func Identify(ctx context.Context, registry *bond.Registry, user User) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Identify(ctx, user)
}

func Track(ctx context.Context, registry *bond.Registry, event Event) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Track(ctx, event)
}

func Page(ctx context.Context, registry *bond.Registry, page PageView) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Page(ctx, page)
}

func GroupForApp(ctx context.Context, registry *bond.Registry, groupID string, traits Properties) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return Group(ctx, provider, groupID, traits)
}

func FlushForApp(ctx context.Context, registry *bond.Registry) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return Flush(ctx, provider)
}

func ResetForApp(ctx context.Context, registry *bond.Registry) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return Reset(ctx, provider)
}

type Properties map[string]any

type User struct {
	UserID string     `json:"userId"`
	Email  string     `json:"email,omitempty"`
	Name   string     `json:"name,omitempty"`
	Traits Properties `json:"traits,omitempty"`
}

type Event struct {
	Name        string     `json:"name"`
	UserID      string     `json:"userId,omitempty"`
	AnonymousID string     `json:"anonymousId,omitempty"`
	Properties  Properties `json:"properties,omitempty"`
	Timestamp   time.Time  `json:"timestamp,omitzero"`
}

type PageView struct {
	UserID      string     `json:"userId,omitempty"`
	AnonymousID string     `json:"anonymousId,omitempty"`
	Name        string     `json:"name,omitempty"`
	Category    string     `json:"category,omitempty"`
	URL         string     `json:"url,omitempty"`
	Path        string     `json:"path,omitempty"`
	Referrer    string     `json:"referrer,omitempty"`
	Properties  Properties `json:"properties,omitempty"`
}

type Tracker interface {
	Track(context.Context, Event) error
}

type Provider interface {
	Tracker
	Identify(context.Context, User) error
	Page(context.Context, PageView) error
}

type GroupProvider interface {
	Group(context.Context, string, Properties) error
}

type Flusher interface {
	Flush(context.Context) error
}

type Resetter interface {
	Reset(context.Context) error
}

func Group(ctx context.Context, provider Provider, groupID string, traits Properties) error {
	groups, ok := provider.(GroupProvider)
	if !ok {
		return ErrGroupUnsupported
	}
	return groups.Group(ctx, groupID, traits)
}

func Flush(ctx context.Context, provider Provider) error {
	if sink, ok := provider.(Flusher); ok {
		return sink.Flush(ctx)
	}
	return nil
}

func Reset(ctx context.Context, provider Provider) error {
	if sink, ok := provider.(Resetter); ok {
		return sink.Reset(ctx)
	}
	return nil
}
