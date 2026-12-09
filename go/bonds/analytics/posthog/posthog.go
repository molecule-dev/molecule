// Package posthog implements the PostHog events ingestion API.
package posthog

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey        string `json:"-"`
	Host          string `json:"-"`
	GroupType     string
	Timeout       time.Duration
	Client        httpclient.Client `json:"-"`
	FlushAt       int
	FlushInterval time.Duration
	Logger        *slog.Logger `json:"-"`
}

type Provider struct {
	wire      vendorwire.Transport
	apiKey    string
	groupType string
	queue     *batchQueue
}

type captured struct {
	Event      string               `json:"event"`
	Properties analytics.Properties `json:"properties"`
	Timestamp  string               `json:"timestamp"`
	UUID       string               `json:"uuid"`
}

var _ analytics.Provider = (*Provider)(nil)
var _ analytics.GroupProvider = (*Provider)(nil)
var _ analytics.Flusher = (*Provider)(nil)
var _ analytics.Resetter = (*Provider)(nil)

const defaultHost = "https://us.i.posthog.com"
const euCloudHost = "https://eu.i.posthog.com"

func (Config) String() string        { return "PostHog analytics configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "PostHog analytics provider" }
func (p *Provider) GoString() string { return p.String() }

func SecretDefinitions() []secrets.Definition {
	host, optional := defaultHost, false
	return []secrets.Definition{
		{Key: "POSTHOG_API_KEY", Description: "PostHog project API key from Project settings.", HelpURL: "https://app.posthog.com/settings/project", Example: "phc_..."},
		{Key: "POSTHOG_HOST", Description: "Origin of the configured PostHog instance.", Required: &optional, Example: defaultHost, Default: &host},
	}
}

// NewFromEnv layers explicit options over PostHog deployment settings and enables batching.
func NewFromEnv(config Config) (*Provider, error) {
	config.APIKey, config.Host = deploymentCredentials(config.APIKey, config.Host, config.Client == nil)
	if config.GroupType == "" {
		config.GroupType = os.Getenv("POSTHOG_GROUP_TYPE")
	}
	if config.FlushAt == 0 {
		config.FlushAt = 20
	}
	if config.FlushInterval == 0 {
		config.FlushInterval = 10 * time.Second
	}
	if config.APIKey == "" {
		logger := config.Logger
		if logger == nil {
			logger = slog.Default()
		}
		service := secrets.New(nil)
		_ = service.Register(SecretDefinitions()...)
		logger.Warn(service.NotConfigured("POSTHOG_API_KEY", "analytics").Error())
	}
	return New(config)
}

func deploymentCredentials(key, host string, useEnvironment bool) (string, string) {
	configuredHost := strings.TrimRight(os.Getenv("POSTHOG_HOST"), "/")
	host = strings.TrimRight(host, "/")
	if host == "" {
		host = configuredHost
	}
	switch host {
	case "", configuredHost, defaultHost, euCloudHost:
		if key == "" && useEnvironment {
			key = os.Getenv("POSTHOG_API_KEY")
		}
	}
	return key, host
}

// NewClient constructs an independently configured PostHog ingestion client.
func NewClient(apiKey, host string) (*Provider, error) {
	return NewFromEnv(Config{APIKey: apiKey, Host: host})
}

func New(config Config) (*Provider, error) {
	if config.Host == "" {
		config.Host = defaultHost
	}
	if config.GroupType == "" {
		config.GroupType = "company"
	}
	transport, err := vendorwire.NewWithoutRedirects(config.Host, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	if config.FlushAt < 0 || config.FlushAt > maxBatchEvents || config.FlushInterval < 0 {
		return nil, errors.New("posthog: invalid batch settings")
	}
	provider := &Provider{wire: transport, apiKey: config.APIKey, groupType: config.GroupType}
	if config.APIKey != "" && (config.FlushAt != 0 || config.FlushInterval != 0) {
		if config.FlushAt == 0 {
			config.FlushAt = 20
		}
		if config.FlushInterval == 0 {
			config.FlushInterval = 10 * time.Second
		}
		provider.queue = newBatchQueue(config.FlushAt, config.FlushInterval, provider.send)
	}
	return provider, nil
}

func (p *Provider) Identify(ctx context.Context, user analytics.User) error {
	props := analytics.Properties{}
	if user.Email != "" {
		props["email"] = user.Email
	}
	if user.Name != "" {
		props["name"] = user.Name
	}
	maps.Copy(props, user.Traits)
	return p.emit(ctx, "$identify", user.UserID, analytics.Properties{"$set": props}, time.Time{})
}

func (p *Provider) Track(ctx context.Context, event analytics.Event) error {
	return p.emit(ctx, event.Name, identity(event.UserID, event.AnonymousID), event.Properties, event.Timestamp)
}

func (p *Provider) Page(ctx context.Context, page analytics.PageView) error {
	props := analytics.Properties{}
	for name, value := range map[string]string{
		"$current_url": page.URL, "$pathname": page.Path, "$referrer": page.Referrer,
		"page_name": page.Name, "page_category": page.Category,
	} {
		if value != "" {
			props[name] = value
		}
	}
	maps.Copy(props, page.Properties)
	return p.emit(ctx, "$pageview", identity(page.UserID, page.AnonymousID), props, time.Time{})
}

func (p *Provider) Group(ctx context.Context, groupID string, traits analytics.Properties) error {
	if traits == nil {
		traits = analytics.Properties{}
	}
	return p.emit(ctx, "$groupidentify", "$"+p.groupType+"_"+groupID, analytics.Properties{
		"$group_type": p.groupType, "$group_key": groupID, "$group_set": traits,
	}, time.Time{})
}

func (p *Provider) emit(ctx context.Context, event, distinctID string, traits analytics.Properties, timestamp time.Time) error {
	if p.apiKey == "" {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if event == "" || distinctID == "" {
		return errors.New("posthog: event name and distinct ID are required")
	}
	properties := make(analytics.Properties, len(traits)+1)
	maps.Copy(properties, traits)
	properties["distinct_id"] = distinctID
	if timestamp.IsZero() {
		timestamp = time.Now()
	}
	encoded, err := json.Marshal(captured{event, properties, timestamp.UTC().Format("2006-01-02T15:04:05.000Z"), uuid.New()})
	if err != nil {
		return errors.New("posthog: event properties could not be encoded")
	}
	if len(encoded)+1 > maxBatchBytes {
		return ErrEventTooLarge
	}
	if p.queue != nil {
		return p.queue.enqueue(encoded)
	}
	return p.send(ctx, []json.RawMessage{encoded})
}

func (p *Provider) send(ctx context.Context, batch []json.RawMessage) error {
	_, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/batch/", Body: struct {
		APIKey string            `json:"api_key"`
		Batch  []json.RawMessage `json:"batch"`
	}{p.apiKey, batch}})
	return err
}

// Flush delivers queued events and returns any sanitized upstream failure.
func (p *Provider) Flush(ctx context.Context) error {
	if p.queue == nil {
		return nil
	}
	return p.queue.flush(ctx)
}

// Shutdown stops the automatic flush loop and attempts to deliver its remaining events.
func (p *Provider) Shutdown(ctx context.Context) error {
	if p.queue == nil {
		return nil
	}
	return p.queue.shutdown(ctx)
}

// Reset is a no-op because the server provider holds no ambient identity.
func (p *Provider) Reset(context.Context) error { return nil }

func identity(userID, anonymousID string) string {
	if userID != "" {
		return userID
	}
	if anonymousID != "" {
		return anonymousID
	}
	return "anonymous"
}
