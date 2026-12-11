// Package webhook sends signed notifications to a configured HTTP endpoint.
package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/notifications"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	urlKey    = "NOTIFICATIONS_WEBHOOK_URL"
	secretKey = "NOTIFICATIONS_WEBHOOK_SECRET"
)

type Config struct {
	URL     string `json:"-"`
	Secret  string `json:"-"`
	Timeout time.Duration
	Client  httpclient.Client `json:"-"`
	Clock   func() time.Time  `json:"-"`
}

type Provider struct {
	endpoint vendorwire.Endpoint
	clock    func() time.Time
	secret   []byte
	enabled  bool
}

var _ notifications.Provider = (*Provider)(nil)

func (Config) String() string        { return "webhook notification configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "webhook notification provider" }
func (p *Provider) GoString() string { return p.String() }

// SecretDefinitions lists the destination and optional HMAC key for bootstrap reporting.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		{Key: urlKey, Description: "Notification webhook URL — HTTPS endpoint that receives notification POSTs from your app.", Example: "https://example.com/hooks/notify"},
		{Key: secretKey, Required: &optional, Description: "Notification webhook signing secret — Shared secret used to HMAC-sign webhook payloads so the receiver can verify them; share it with the receiving service. Auto-generated at scaffold — no manual setup needed."},
	}
}

// NewFromSecrets reads a consistent configuration from the application's secret service.
// A nil service uses the process environment.
func NewFromSecrets(ctx context.Context, source *secrets.Service) (*Provider, error) {
	if source == nil {
		source = secrets.New(nil)
	}
	values, err := source.GetMany(ctx, []string{urlKey, secretKey})
	if err != nil {
		return nil, err
	}
	return New(Config{URL: values[urlKey], Secret: values[secretKey]})
}

func New(config Config) (*Provider, error) {
	clock := config.Clock
	if clock == nil {
		clock = time.Now
	}
	p := &Provider{clock: clock, secret: []byte(config.Secret)}
	if config.URL == "" {
		return p, nil
	}
	endpoint, err := vendorwire.NewEndpointWithoutRedirects(config.URL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	p.endpoint, p.enabled = endpoint, true
	return p, nil
}

func (*Provider) Name() string { return "webhook" }

func (p *Provider) Send(ctx context.Context, notification notifications.Notification) notifications.Result {
	if !p.enabled {
		return notifications.Result{Error: "Webhook URL not configured."}
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(struct {
		Subject   string         `json:"subject"`
		Body      string         `json:"body"`
		Timestamp string         `json:"timestamp"`
		Metadata  map[string]any `json:"metadata,omitzero"`
	}{notification.Subject, notification.Body, p.clock().UTC().Format("2006-01-02T15:04:05.000Z"), notification.Metadata})
	if err != nil {
		return notifications.Result{Error: "Webhook notification could not be encoded."}
	}
	payload := bytes.TrimSuffix(encoded.Bytes(), []byte("\n"))
	header := http.Header{"Content-Type": {"application/json"}}
	if len(p.secret) != 0 {
		header.Set("X-Signature-256", "sha256="+webhook.Sign(payload, p.secret))
	}
	response, err := p.endpoint.Do(ctx, httpclient.Request{Method: http.MethodPost, Header: header, Body: payload})
	if err != nil {
		message := "Webhook delivery failed."
		if response.Status != 0 {
			message = fmt.Sprintf("Webhook returned HTTP %d", response.Status)
		}
		return notifications.Result{Error: message}
	}
	return notifications.Result{Success: true}
}
