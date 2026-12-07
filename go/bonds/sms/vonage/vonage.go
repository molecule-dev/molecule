// Package vonage sends SMS through the Vonage SMS API.
package vonage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey, APISecret, DefaultFrom, BaseURL string
	Timeout                                 time.Duration
	Client                                  httpclient.Client
}

type Provider struct {
	transport vendorwire.Transport
	config    Config
}

var _ sms.Provider = (*Provider)(nil)

type Rejected struct{ Code int }

func (e *Rejected) Error() string {
	return fmt.Sprintf("sms vonage: message rejected (code %d)", e.Code)
}

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("VONAGE_API_KEY")
	}
	if config.APISecret == "" {
		config.APISecret = os.Getenv("VONAGE_API_SECRET")
	}
	if config.DefaultFrom == "" {
		config.DefaultFrom = os.Getenv("VONAGE_FROM_NUMBER")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://rest.nexmo.com"
	}
	transport, err := vendorwire.New(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{transport: transport, config: config}, nil
}

func (p *Provider) Send(ctx context.Context, to, message string, options sms.Options) (sms.Result, error) {
	if err := sms.Validate(to, message, options); err != nil {
		return sms.Result{}, err
	}
	if p.config.APIKey == "" || p.config.APISecret == "" {
		return sms.Result{}, errors.New("sms vonage: API key and secret are required")
	}
	from := options.From
	if from == "" {
		from = p.config.DefaultFrom
	}
	if from == "" {
		return sms.Result{}, sms.ErrSenderRequired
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
	if err := json.Unmarshal(response.Body, &data); err != nil || len(data.Messages) != 1 {
		return sms.Result{}, errors.New("sms vonage: invalid message response")
	}
	sent := data.Messages[0]
	if sent.Status != "0" {
		code, _ := strconv.Atoi(sent.Status)
		return sms.Result{}, &Rejected{Code: code}
	}
	if sent.ID == "" {
		sent.ID = sent.NormalizedID
	}
	if sent.ID == "" {
		return sms.Result{}, errors.New("sms vonage: response omitted the message identifier")
	}
	if sent.To == "" {
		sent.To = to
	}
	return sms.Result{ID: sent.ID, To: sent.To, Status: sms.Queued}, nil
}

func (p *Provider) SendBulk(ctx context.Context, messages []sms.Message) sms.BatchResult {
	return sms.SendBulk(ctx, p, messages)
}

func (p *Provider) GetStatus(context.Context, string) (sms.Delivery, error) {
	return sms.Delivery{}, sms.ErrStatusPolling
}
