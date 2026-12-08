// Package axiom implements the Axiom NDJSON ingest API.
package axiom

import (
	"context"
	"maps"
	"os"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/internal/axiomwire"
)

type Config = axiomwire.Config
type Stats = axiomwire.Stats

const DefaultAPIURL = axiomwire.DefaultAPIURL

// Ingester is a bounded NDJSON writer shared by analytics and other telemetry sources.
type Ingester struct {
	queue   *axiomwire.Ingester
	dataset string
}

type Provider struct {
	*Ingester
}

var _ analytics.Provider = (*Provider)(nil)
var _ analytics.GroupProvider = (*Provider)(nil)
var _ analytics.Flusher = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	ingester, err := NewIngester(config)
	if err != nil {
		return nil, err
	}
	return &Provider{Ingester: ingester}, nil
}

// NewFromEnv fills missing Axiom settings from the environment.
func NewFromEnv(config Config) (*Provider, error) {
	return New(environment(config))
}

// NewIngesterFromEnv fills missing Axiom settings for a direct ingest client.
func NewIngesterFromEnv(config Config) (*Ingester, error) {
	return NewIngester(environment(config))
}

func environment(config Config) Config {
	for _, item := range []struct {
		value *string
		name  string
	}{
		{&config.Token, "AXIOM_TOKEN"}, {&config.Dataset, "AXIOM_DATASET"},
		{&config.Organization, "AXIOM_ORG_ID"}, {&config.EdgeURL, "AXIOM_EDGE_URL"},
		{&config.Environment, "NODE_ENV"},
	} {
		if *item.value == "" {
			*item.value = os.Getenv(item.name)
		}
	}
	return config
}

func NewIngester(config Config) (*Ingester, error) {
	queue, err := axiomwire.New(config)
	if err != nil {
		return nil, err
	}
	if queue == nil {
		return &Ingester{}, nil
	}
	return &Ingester{queue: queue, dataset: config.Dataset}, nil
}

func (i *Ingester) Enabled() bool { return i != nil && i.queue != nil }

func (i *Ingester) Dataset() string {
	if i == nil {
		return ""
	}
	return i.dataset
}

func (i *Ingester) Ingest(event analytics.Properties) {
	if i.Enabled() {
		i.queue.Enqueue(event)
	}
}

func IngestURL(dataset, edge string) string { return axiomwire.IngestURL(dataset, edge) }

func RetryAfter(value string, now time.Time) *time.Duration { return axiomwire.RetryAfter(value, now) }

func SafeStringify(value any) ([]byte, error) { return axiomwire.SafeStringify(value) }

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
	if p.Enabled() {
		payload := payloadFor("group", "group", "", "", traits, time.Time{})
		add(payload, "groupId", groupID)
		p.Ingest(payload)
	}
	return nil
}

func (i *Ingester) Flush(ctx context.Context) error {
	if !i.Enabled() {
		return nil
	}
	return i.queue.Flush(ctx)
}

func (i *Ingester) Shutdown(ctx context.Context) error {
	if !i.Enabled() {
		return nil
	}
	return i.queue.Shutdown(ctx)
}

func (i *Ingester) Stats() Stats {
	if !i.Enabled() {
		return Stats{}
	}
	return i.queue.Stats()
}

func (p *Provider) emit(kind, event, userID, anonymousID string, properties analytics.Properties, timestamp time.Time) {
	if p.Enabled() {
		p.Ingest(payloadFor(kind, event, userID, anonymousID, properties, timestamp))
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
	} else {
		delete(value, key)
	}
}
