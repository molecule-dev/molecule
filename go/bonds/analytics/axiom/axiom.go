// Package axiom implements the Axiom NDJSON ingest API.
package axiom

import (
	"context"
	"maps"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/internal/axiomwire"
)

type Config = axiomwire.Config
type Stats = axiomwire.Stats

type Provider struct {
	queue *axiomwire.Ingester
}

var _ analytics.Provider = (*Provider)(nil)
var _ analytics.GroupProvider = (*Provider)(nil)
var _ analytics.Flusher = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	queue, err := axiomwire.New(config)
	if err != nil {
		return nil, err
	}
	return &Provider{queue: queue}, nil
}

func (p *Provider) Enabled() bool { return p.queue != nil }

func (p *Provider) Identify(_ context.Context, user analytics.User) error {
	properties := make(analytics.Properties, len(user.Traits)+2)
	maps.Copy(properties, user.Traits)
	add(properties, "email", user.Email)
	add(properties, "name", user.Name)
	p.emit("identify", "user.identified", user.UserID, "", properties, time.Time{})
	return nil
}

func (p *Provider) Track(_ context.Context, event analytics.Event) error {
	p.emit("track", event.Name, event.UserID, event.AnonymousID, event.Properties, event.Timestamp)
	return nil
}

func (p *Provider) Page(_ context.Context, page analytics.PageView) error {
	properties := make(analytics.Properties, len(page.Properties)+5)
	maps.Copy(properties, page.Properties)
	add(properties, "name", page.Name)
	add(properties, "category", page.Category)
	add(properties, "url", page.URL)
	add(properties, "path", page.Path)
	add(properties, "referrer", page.Referrer)
	p.emit("page", "page.view", page.UserID, page.AnonymousID, properties, time.Time{})
	return nil
}

func (p *Provider) Group(_ context.Context, groupID string, traits analytics.Properties) error {
	if p.queue != nil {
		payload := payloadFor("group", "group", "", "", traits, time.Time{})
		add(payload, "groupId", groupID)
		p.queue.Enqueue(payload)
	}
	return nil
}

func (p *Provider) Flush(ctx context.Context) error {
	if p.queue == nil {
		return nil
	}
	return p.queue.Flush(ctx)
}

func (p *Provider) Shutdown(ctx context.Context) error {
	if p.queue == nil {
		return nil
	}
	return p.queue.Shutdown(ctx)
}

func (p *Provider) Stats() Stats {
	if p.queue == nil {
		return Stats{}
	}
	return p.queue.Stats()
}

func (p *Provider) emit(kind, event, userID, anonymousID string, properties analytics.Properties, timestamp time.Time) {
	if p.queue != nil {
		p.queue.Enqueue(payloadFor(kind, event, userID, anonymousID, properties, timestamp))
	}
}

func payloadFor(kind, event, userID, anonymousID string, properties analytics.Properties, timestamp time.Time) analytics.Properties {
	if timestamp.IsZero() {
		timestamp = time.Now()
	}
	value := analytics.Properties{"_time": timestamp.UTC().Format("2006-01-02T15:04:05.000Z"), "kind": kind, "event": event}
	add(value, "userId", userID)
	add(value, "anonymousId", anonymousID)
	if properties != nil {
		value["properties"] = properties
	}
	return value
}

func add(value analytics.Properties, key, field string) {
	if field != "" {
		value[key] = field
	}
}
