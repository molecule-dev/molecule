// Package posthog implements the PostHog events ingestion API.
package posthog

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey    string
	Host      string
	GroupType string
	Timeout   time.Duration
	Client    httpclient.Client
}

type Provider struct {
	wire      vendorwire.Transport
	apiKey    string
	groupType string
}

type captured struct {
	Event      string               `json:"event"`
	Properties analytics.Properties `json:"properties"`
	Timestamp  time.Time            `json:"timestamp,omitzero"`
}

var _ analytics.Provider = (*Provider)(nil)
var _ analytics.GroupProvider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Host == "" {
		config.Host = "https://us.i.posthog.com"
	}
	if config.GroupType == "" {
		config.GroupType = "company"
	}
	transport, err := vendorwire.New(config.Host, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: transport, apiKey: config.APIKey, groupType: config.GroupType}, nil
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
	if event == "" || distinctID == "" {
		return errors.New("posthog: event name and distinct ID are required")
	}
	properties := make(analytics.Properties, len(traits)+1)
	maps.Copy(properties, traits)
	properties["distinct_id"] = distinctID
	_, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/batch/", Body: struct {
		APIKey string     `json:"api_key"`
		Batch  []captured `json:"batch"`
	}{p.apiKey, []captured{{event, properties, timestamp}}}})
	return err
}

func identity(userID, anonymousID string) string {
	if userID != "" {
		return userID
	}
	if anonymousID != "" {
		return anonymousID
	}
	return "anonymous"
}
