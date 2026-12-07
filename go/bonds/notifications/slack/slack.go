// Package slack sends operational notifications using a Slack incoming webhook.
package slack

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/notifications"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	WebhookURL string
	Timeout    time.Duration
	Client     httpclient.Client
}

type Provider struct {
	endpoint vendorwire.Endpoint
	enabled  bool
}

var _ notifications.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.WebhookURL == "" {
		return &Provider{}, nil
	}
	endpoint, err := vendorwire.NewEndpoint(config.WebhookURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{endpoint: endpoint, enabled: true}, nil
}

func (*Provider) Name() string { return "slack" }

func (p *Provider) Send(ctx context.Context, notification notifications.Notification) notifications.Result {
	if !p.enabled {
		return notifications.Result{Error: "Slack webhook URL not configured."}
	}
	response, err := p.endpoint.Do(ctx, httpclient.Request{Method: http.MethodPost, Body: struct {
		Text string `json:"text"`
	}{"*" + notification.Subject + "*\n" + notification.Body}})
	if err != nil {
		message := "Slack webhook delivery failed."
		if response.Status != 0 {
			message = fmt.Sprintf("Slack returned HTTP %d", response.Status)
		}
		return notifications.Result{Error: message}
	}
	return notifications.Result{Success: true}
}
