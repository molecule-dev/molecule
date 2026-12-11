// Package slack sends operational notifications using a Slack incoming webhook.
package slack

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/notifications"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	WebhookURL string `json:"-"`
	Timeout    time.Duration
	Client     httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Slack notifications configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	endpoint vendorwire.Endpoint
	enabled  bool
}

var _ notifications.Provider = (*Provider)(nil)

const webhookKey = "NOTIFICATIONS_SLACK_WEBHOOK_URL"

// SecretDefinitions describes the incoming webhook configuration.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: webhookKey, Required: &required, HelpURL: "https://api.slack.com/apps",
		Description: "Slack incoming webhook URL — Create a Slack app → Incoming Webhooks → Add New Webhook to Workspace, then copy the URL.",
		Example:     "https://hooks.slack.com/services/T00000000/B00000000/XXXX"}}
}

func New(config Config) (*Provider, error) {
	address := strings.TrimSpace(config.WebhookURL)
	if address == "" {
		address = strings.TrimSpace(os.Getenv(webhookKey))
	}
	if address == "" {
		return &Provider{}, nil
	}
	endpoint, err := vendorwire.NewEndpointWithoutRedirects(address, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{endpoint: endpoint, enabled: true}, nil
}

func (*Provider) Name() string       { return "slack" }
func (*Provider) String() string     { return "Slack notifications provider" }
func (p *Provider) GoString() string { return p.String() }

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
