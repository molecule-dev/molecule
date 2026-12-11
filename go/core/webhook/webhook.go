package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

const Category = "webhook"

var ErrRegistrationNotFound = errors.New("webhook: registration not found")
var ErrDeliveryNotFound = errors.New("webhook: delivery not found")
var ErrClosed = errors.New("webhook: provider closed")
var ErrQueueFull = errors.New("webhook: delivery queue full")

type Options struct {
	Secret     string
	Headers    http.Header
	RetryCount *int
}

type optionsWire struct {
	Secret     string                     `json:"secret,omitempty"`
	Headers    map[string]json.RawMessage `json:"headers,omitempty"`
	RetryCount *int                       `json:"retryCount,omitempty"`
}

func (o Options) MarshalJSON() ([]byte, error) {
	wire := optionsWire{Secret: o.Secret, RetryCount: o.RetryCount, Headers: make(map[string]json.RawMessage, len(o.Headers))}
	for name, values := range o.Headers {
		var value any = values
		if len(values) == 1 {
			value = values[0]
		}
		encoded, err := json.Marshal(value)
		if err != nil {
			return nil, err
		}
		wire.Headers[name] = encoded
	}
	return json.Marshal(wire)
}

func (o *Options) UnmarshalJSON(payload []byte) error {
	var wire optionsWire
	if err := json.Unmarshal(payload, &wire); err != nil {
		return err
	}
	headers := make(http.Header, len(wire.Headers))
	for name, encoded := range wire.Headers {
		var values []string
		var text *string
		if json.Unmarshal(encoded, &text) == nil && text != nil {
			values = []string{*text}
		} else if err := json.Unmarshal(encoded, &values); err != nil {
			return err
		}
		key := http.CanonicalHeaderKey(name)
		if _, duplicate := headers[key]; duplicate {
			return errors.New("webhook: duplicate header name")
		}
		headers[key] = values
	}
	*o = Options{Secret: wire.Secret, Headers: headers, RetryCount: wire.RetryCount}
	return nil
}

func (Options) String() string     { return "Webhook registration options" }
func (o Options) GoString() string { return o.String() }

type Registration struct {
	ID        string    `json:"id"`
	URL       string    `json:"url"`
	Events    []string  `json:"events"`
	Secret    string    `json:"secret"`
	Active    bool      `json:"active"`
	CreatedAt time.Time `json:"createdAt"`
}

func (Registration) String() string     { return "Webhook registration" }
func (r Registration) GoString() string { return r.String() }

type Result struct {
	WebhookID  string `json:"webhookId"`
	DeliveryID string `json:"deliveryId"`
	Status     int    `json:"status"`
	Success    bool   `json:"success"`
	DurationMS int64  `json:"duration"`
}

type Delivery struct {
	ID         string          `json:"id"`
	WebhookID  string          `json:"webhookId"`
	Event      string          `json:"event"`
	Payload    json.RawMessage `json:"payload"`
	Status     int             `json:"status"`
	Success    bool            `json:"success"`
	DurationMS int64           `json:"duration"`
	CreatedAt  time.Time       `json:"createdAt"`
}

type Page struct {
	Limit  int `json:"limit,omitempty"`
	Offset int `json:"offset,omitempty"`
}

type Provider interface {
	Register(context.Context, string, []string, Options) (Registration, error)
	Unregister(context.Context, string) error
	Dispatch(context.Context, string, any) ([]Result, error)
	List(context.Context) ([]Registration, error)
	GetDeliveryLog(context.Context, string, Page) ([]Delivery, error)
	Retry(context.Context, string) (Result, error)
}
