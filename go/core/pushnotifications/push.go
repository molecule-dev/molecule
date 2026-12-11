// Package pushnotifications defines application-scoped browser push delivery.
package pushnotifications

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"sync"
)

const Category = "push-notifications"

var (
	ErrInvalid     = errors.New("push: invalid subscription, payload or delivery settings")
	ErrTooLarge    = errors.New("push: subscription or payload too large")
	ErrNoVAPIDKeys = errors.New("push: provider does not hold local VAPID keys")
)

type Keys struct {
	P256DH string `json:"p256dh"`
	Auth   string `json:"auth"`
}

type Subscription struct {
	Endpoint string `json:"endpoint"`
	Keys     Keys   `json:"keys"`
}

type Action struct {
	Action string `json:"action"`
	Title  string `json:"title"`
	Icon   string `json:"icon,omitempty"`
}

type Display struct {
	Body               string         `json:"body,omitempty"`
	Icon               string         `json:"icon,omitempty"`
	Badge              string         `json:"badge,omitempty"`
	Image              string         `json:"image,omitempty"`
	Tag                string         `json:"tag,omitempty"`
	Data               map[string]any `json:"data,omitempty"`
	Actions            []Action       `json:"actions,omitempty"`
	RequireInteraction *bool          `json:"requireInteraction,omitempty"`
	Silent             *bool          `json:"silent,omitempty"`
}

type Payload struct {
	Title   string   `json:"title"`
	Options *Display `json:"options,omitempty"`
}

type Urgency string

const (
	VeryLow Urgency = "very-low"
	Low     Urgency = "low"
	Normal  Urgency = "normal"
	High    Urgency = "high"
)

type Options struct {
	TTL     *int    `json:"ttl,omitempty"`
	Urgency Urgency `json:"urgency,omitempty"`
	Topic   string  `json:"topic,omitempty"`
}

type Result struct {
	StatusCode int               `json:"statusCode"`
	Headers    map[string]string `json:"headers"`
	Body       string            `json:"body"`
}

type DeliveryError struct{ Result }

func (e *DeliveryError) Error() string {
	return fmt.Sprintf("push: upstream rejected delivery (HTTP %d)", e.StatusCode)
}

func Gone(err error) bool {
	var delivery *DeliveryError
	if errors.As(err, &delivery) && (delivery.StatusCode == 404 || delivery.StatusCode == 410) {
		return true
	}
	return isGoneStatus(err)
}

type BatchResult struct {
	Subscription Subscription `json:"subscription"`
	Result       *Result      `json:"result,omitempty"`
	Error        error        `json:"error,omitempty"`
}

type VAPIDKeys struct {
	PublicKey  string `json:"publicKey"`
	PrivateKey string `json:"privateKey"`
}

func (VAPIDKeys) String() string     { return "Web Push signing key pair" }
func (k VAPIDKeys) GoString() string { return k.String() }

type VAPIDConfig struct {
	Subject string `json:"email"`
	VAPIDKeys
}

type Provider interface {
	Configure(*VAPIDConfig) error
	Send(context.Context, Subscription, Payload, *Options) (Result, error)
	SendMany(context.Context, []Subscription, Payload, *Options) []BatchResult
	GenerateVAPIDKeys() (VAPIDKeys, error)
	PublicKey() string
}

type Sender interface {
	Send(context.Context, Subscription, Payload, *Options) (Result, error)
}

type PublicKeyFetcher interface {
	FetchPublicKey(context.Context) (string, error)
}

func FetchPublicKey(ctx context.Context, provider Provider) (string, error) {
	if provider == nil {
		return "", ErrUnbonded
	}
	if fetched, ok := provider.(PublicKeyFetcher); ok {
		return fetched.FetchPublicKey(ctx)
	}
	return provider.PublicKey(), nil
}

var topic = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

const (
	MaxPayloadBytes  = 3072
	MaxKeyBytes      = 512
	MaxEndpointBytes = 2048
)

func Validate(subscription Subscription, payload Payload, options *Options) ([]byte, error) {
	if len(subscription.Endpoint) > MaxEndpointBytes || len(subscription.Keys.P256DH) > MaxKeyBytes || len(subscription.Keys.Auth) > MaxKeyBytes {
		return nil, ErrTooLarge
	}
	endpoint, err := url.Parse(subscription.Endpoint)
	if err != nil || endpoint.Scheme != "https" || endpoint.Opaque != "" || endpoint.Hostname() == "" || endpoint.User != nil ||
		endpoint.Fragment != "" || strings.ContainsAny(endpoint.Hostname(), "%\\/") || endpoint.Port() == "0" ||
		subscription.Keys.P256DH == "" || subscription.Keys.Auth == "" || strings.TrimSpace(payload.Title) == "" {
		return nil, ErrInvalid
	}
	if options != nil {
		if options.TTL != nil && (*options.TTL < 0 || *options.TTL > 2_147_483_647) || options.Topic != "" && !topic.MatchString(options.Topic) {
			return nil, ErrInvalid
		}
		switch options.Urgency {
		case "", VeryLow, Low, Normal, High:
		default:
			return nil, ErrInvalid
		}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, ErrInvalid
	}
	if len(body) > MaxPayloadBytes {
		return nil, ErrTooLarge
	}
	return body, nil
}

// SendMany limits outbound work while preserving input order and partial failures.
func SendMany(ctx context.Context, provider Sender, subscriptions []Subscription, payload Payload, options *Options) []BatchResult {
	results := make([]BatchResult, len(subscriptions))
	jobs := make(chan int)
	var workers sync.WaitGroup
	for range min(len(subscriptions), 8) {
		workers.Go(func() {
			for index := range jobs {
				subscription := subscriptions[index]
				result, err := send(ctx, provider, subscription, payload, options)
				out := BatchResult{Subscription: subscription, Error: err}
				if err == nil {
					out.Result = &result
				}
				results[index] = out
			}
		})
	}
	for index := range subscriptions {
		jobs <- index
	}
	close(jobs)
	workers.Wait()
	return results
}
