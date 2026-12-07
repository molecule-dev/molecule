// Package mixpanel implements Mixpanel's event, person and group ingestion APIs.
package mixpanel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	Token     string
	Endpoint  string
	GroupType string
	Timeout   time.Duration
	Client    httpclient.Client
}

type Provider struct {
	wire      vendorwire.Transport
	token     string
	groupType string
}

var _ analytics.Provider = (*Provider)(nil)
var _ analytics.GroupProvider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Endpoint == "" {
		config.Endpoint = "https://api.mixpanel.com"
	}
	if config.GroupType == "" {
		config.GroupType = "company"
	}
	wire, err := vendorwire.New(config.Endpoint, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, token: config.Token, groupType: config.GroupType}, nil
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
	return p.emit(ctx, "/engage", analytics.Properties{"$token": p.token, "$distinct_id": user.UserID, "$set": traits})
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
	if traits == nil {
		traits = analytics.Properties{}
	}
	return p.emit(ctx, "/groups", analytics.Properties{
		"$token": p.token, "$group_key": p.groupType, "$group_id": groupID, "$set": traits,
	})
}

func (p *Provider) event(ctx context.Context, name string, properties analytics.Properties) error {
	properties["token"] = p.token
	return p.emit(ctx, "/track", analytics.Properties{"event": name, "properties": properties})
}

func (p *Provider) emit(ctx context.Context, path string, body analytics.Properties) error {
	if p.token == "" {
		return nil
	}
	response, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: path,
		Query: url.Values{"verbose": {"1"}}, Body: []analytics.Properties{body},
	})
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
