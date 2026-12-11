// Package vonage sends SMS through the Vonage SMS API.
package vonage

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL = "https://rest.nexmo.com"
	keyName        = "VONAGE_API_KEY"
	secretName     = "VONAGE_API_SECRET"
	senderName     = "VONAGE_FROM_NUMBER"
)

type Config struct {
	APIKey               string `json:"-"`
	APISecret            string `json:"-"`
	DefaultFrom, BaseURL string
	Timeout              time.Duration
	Client               httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Vonage SMS configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	transport vendorwire.Transport
	config    Config
	secrets   *secrets.Service
}

func (*Provider) String() string     { return "Vonage SMS provider" }
func (p *Provider) GoString() string { return p.String() }

var _ sms.Provider = (*Provider)(nil)

type Rejected struct{ Code int }

func (e *Rejected) Error() string {
	return fmt.Sprintf("sms vonage: message rejected (code %d)", e.Code)
}

func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: keyName, Required: &required, HelpURL: "https://dashboard.nexmo.com/",
			Description: "Vonage API key — Copy the API key from the Vonage API Dashboard."},
		{Key: secretName, Required: &required, HelpURL: "https://dashboard.nexmo.com/",
			Description: "Vonage API secret — Copy the API secret from the Vonage API Dashboard."},
		{Key: senderName, Required: &required, HelpURL: "https://dashboard.nexmo.com/your-numbers", Example: "+15551234567",
			Description: "Vonage from number — Buy or verify a phone number (or alphanumeric sender ID) in Vonage and use it in E.164 format."},
	}
}

func New(config Config) (*Provider, error) {
	config.BaseURL = strings.TrimRight(cmp.Or(config.BaseURL, DefaultBaseURL), "/")
	if config.Client == nil && config.BaseURL == DefaultBaseURL {
		config.APIKey = cmp.Or(config.APIKey, os.Getenv(keyName))
		config.APISecret = cmp.Or(config.APISecret, os.Getenv(secretName))
	}
	config.DefaultFrom = cmp.Or(config.DefaultFrom, os.Getenv(senderName))
	transport, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	service := secrets.New(nil)
	if err := service.Register(SecretDefinitions()...); err != nil {
		return nil, err
	}
	return &Provider{transport: transport, config: config, secrets: service}, nil
}

func (p *Provider) Send(ctx context.Context, to, message string, options sms.Options) (sms.Result, error) {
	if err := sms.Validate(to, message, options); err != nil {
		return sms.Result{}, err
	}
	if p.config.APIKey == "" {
		return sms.Result{}, p.secrets.NotConfigured(keyName, "SMS delivery")
	}
	if p.config.APISecret == "" {
		return sms.Result{}, p.secrets.NotConfigured(secretName, "SMS delivery")
	}
	from := options.From
	if from == "" {
		from = p.config.DefaultFrom
	}
	if from == "" {
		return sms.Result{}, errors.Join(sms.ErrSenderRequired, p.secrets.NotConfigured(senderName, "SMS delivery"))
	}
	if err := sms.Validate(to, message, sms.Options{From: from}); err != nil {
		return sms.Result{}, err
	}
	if !options.ScheduledAt.IsZero() {
		return sms.Result{}, sms.ErrScheduling
	}
	values := url.Values{"api_key": {p.config.APIKey}, "api_secret": {p.config.APISecret}, "to": {to}, "from": {from}, "text": {message}}
	if options.CallbackURL != "" {
		values.Set("callback", options.CallbackURL)
		values.Set("status-report-req", "true")
	}
	response, err := p.transport.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/sms/json", Body: values.Encode(),
		Header: http.Header{"Content-Type": {"application/x-www-form-urlencoded"}, "Accept": {"application/json"}}})
	if err != nil {
		return sms.Result{}, err
	}
	var data struct {
		Messages []struct {
			ID           string `json:"message-id"`
			NormalizedID string `json:"messageId"`
			To           string `json:"to"`
			Status       string `json:"status"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(response.Body, &data); err != nil || len(data.Messages) == 0 {
		return sms.Result{}, errors.New("sms vonage: invalid message response")
	}
	sent := data.Messages[0]
	if sent.Status != "0" {
		code, err := strconv.Atoi(sent.Status)
		if err != nil || code <= 0 {
			return sms.Result{}, errors.New("sms vonage: invalid message status")
		}
		return sms.Result{}, &Rejected{Code: code}
	}
	id := cmp.Or(sent.NormalizedID, sent.ID)
	if strings.Contains(id, p.config.APISecret) {
		id = ""
	}
	if sent.To == "" || strings.Contains(sent.To, p.config.APISecret) {
		sent.To = to
	}
	return sms.Result{ID: id, To: sent.To, Status: sms.Queued}, nil
}

func (p *Provider) SendBulk(ctx context.Context, messages []sms.Message) sms.BatchResult {
	return sms.SendBulk(ctx, p, messages)
}

func (p *Provider) GetStatus(context.Context, string) (sms.Delivery, error) {
	return sms.Delivery{}, sms.ErrStatusPolling
}
