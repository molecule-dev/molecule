// Package mixpanel implements Mixpanel's event, person and group ingestion APIs.
package mixpanel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	Token     string
	Endpoint  string
	Host      string
	Protocol  string
	GroupType string
	Timeout   time.Duration
	Client    httpclient.Client
	Debug     bool
	Logger    *slog.Logger
}

type Provider struct {
	wire      vendorwire.Transport
	token     string
	groupType string
	debug     *slog.Logger
}

var _ analytics.Provider = (*Provider)(nil)
var _ analytics.GroupProvider = (*Provider)(nil)
var _ analytics.Flusher = (*Provider)(nil)

func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{Key: "MIXPANEL_TOKEN", Description: "Mixpanel project token from Project Settings → Access Keys.",
		HelpURL: "https://mixpanel.com/settings/project"}}
}

// NewFromEnv layers the caller's options over the deployment's Mixpanel configuration.
func NewFromEnv(config Config) (*Provider, error) {
	config = withEnvironment(config)
	if config.Token == "" {
		logger(config.Logger).Warn(notConfigured().Error())
	}
	return New(config)
}

// NewClient constructs a direct ingestion client and requires a project token.
func NewClient(config Config) (*Provider, error) {
	config = withEnvironment(config)
	if config.Token == "" {
		return nil, notConfigured()
	}
	return New(config)
}

func withEnvironment(config Config) Config {
	if config.Token == "" {
		config.Token = os.Getenv("MIXPANEL_TOKEN")
	}
	if config.Endpoint == "" && config.Host == "" {
		host := os.Getenv("MIXPANEL_HOST")
		if strings.Contains(host, "://") {
			config.Endpoint = host
		} else {
			config.Host = host
		}
	}
	if config.GroupType == "" {
		config.GroupType = os.Getenv("MIXPANEL_GROUP_TYPE")
	}
	return config
}

func notConfigured() error {
	service := secrets.New(nil)
	_ = service.Register(SecretDefinitions()...)
	return service.NotConfigured("MIXPANEL_TOKEN", "analytics")
}

func logger(value *slog.Logger) *slog.Logger {
	if value == nil {
		return slog.Default()
	}
	return value
}

func New(config Config) (*Provider, error) {
	if config.Endpoint == "" {
		if config.Protocol == "" {
			config.Protocol = "https"
		}
		if config.Host == "" {
			config.Host = "api.mixpanel.com"
		}
		config.Endpoint = config.Protocol + "://" + config.Host
	}
	if config.GroupType == "" {
		config.GroupType = "company"
	}
	wire, err := vendorwire.New(config.Endpoint, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	provider := &Provider{wire: wire, token: config.Token, groupType: config.GroupType}
	if config.Debug {
		provider.debug = logger(config.Logger)
	}
	return provider, nil
}

func (p *Provider) Identify(ctx context.Context, user analytics.User) error {
	traits := analytics.Properties{}
	if user.Email != "" {
		traits["$email"] = user.Email
	}
	if user.Name != "" {
		traits["$name"] = user.Name
	}
	maps.Copy(traits, user.Traits)
	return p.SetPerson(ctx, user.UserID, traits)
}

// SetPerson applies profile traits to a distinct ID.
func (p *Provider) SetPerson(ctx context.Context, distinctID string, traits analytics.Properties) error {
	return p.emit(ctx, "/engage", analytics.Properties{"$token": p.token, "$distinct_id": distinctID, "$set": traits})
}

func (p *Provider) Track(ctx context.Context, event analytics.Event) error {
	properties := analytics.Properties{}
	if !event.Timestamp.IsZero() {
		properties["time"] = event.Timestamp.Unix()
	}
	identity(properties, event.UserID, event.AnonymousID)
	maps.Copy(properties, event.Properties)
	return p.event(ctx, event.Name, properties)
}

func (p *Provider) Page(ctx context.Context, page analytics.PageView) error {
	properties := analytics.Properties{}
	identity(properties, page.UserID, page.AnonymousID)
	for name, value := range map[string]string{
		"page_url": page.URL, "page_path": page.Path, "page_referrer": page.Referrer,
		"page_name": page.Name, "page_category": page.Category,
	} {
		if value != "" {
			properties[name] = value
		}
	}
	maps.Copy(properties, page.Properties)
	return p.event(ctx, "Page View", properties)
}

func (p *Provider) Group(ctx context.Context, groupID string, traits analytics.Properties) error {
	return p.SetGroup(ctx, p.groupType, groupID, traits)
}

// SetGroup applies traits to an explicitly selected group dimension.
func (p *Provider) SetGroup(ctx context.Context, groupType, groupID string, traits analytics.Properties) error {
	if traits == nil {
		traits = analytics.Properties{}
	}
	return p.emit(ctx, "/groups", analytics.Properties{
		"$token": p.token, "$group_key": groupType, "$group_id": groupID, "$set": traits,
	})
}

// Flush returns after all work performed by this caller's synchronous analytics calls.
func (p *Provider) Flush(context.Context) error { return nil }

func (p *Provider) event(ctx context.Context, name string, properties analytics.Properties) error {
	properties["token"] = p.token
	return p.emit(ctx, "/track", analytics.Properties{"event": name, "properties": properties})
}

func (p *Provider) emit(ctx context.Context, path string, body analytics.Properties) error {
	if p.token == "" {
		return nil
	}
	response, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: path,
		Query: url.Values{"verbose": {"1"}, "ip": {"0"}}, Body: []analytics.Properties{body},
	})
	if p.debug != nil {
		p.debug.DebugContext(ctx, "Mixpanel ingestion", "route", path, "status", response.Status)
	}
	if err != nil {
		return err
	}
	var result struct{ Status int }
	if !bytes.Equal(bytes.TrimSpace(response.Body), []byte("1")) && (json.Unmarshal(response.Body, &result) != nil || result.Status != 1) {
		return errors.New("mixpanel: upstream rejected the event")
	}
	return nil
}

func identity(properties analytics.Properties, userID, anonymousID string) {
	if userID != "" {
		properties["distinct_id"] = userID
	} else if anonymousID != "" {
		properties["distinct_id"] = anonymousID
	}
}
