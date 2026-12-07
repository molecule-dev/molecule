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

type Registration struct {
	ID        string    `json:"id"`
	URL       string    `json:"url"`
	Events    []string  `json:"events"`
	Secret    string    `json:"secret"`
	Active    bool      `json:"active"`
	CreatedAt time.Time `json:"createdAt"`
}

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
	Limit, Offset int
}

type Provider interface {
	Register(context.Context, string, []string, Options) (Registration, error)
	Unregister(context.Context, string) error
	Dispatch(context.Context, string, any) ([]Result, error)
	List(context.Context) ([]Registration, error)
	GetDeliveryLog(context.Context, string, Page) ([]Delivery, error)
	Retry(context.Context, string) (Result, error)
}
