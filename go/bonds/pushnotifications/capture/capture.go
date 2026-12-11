// Package capture intercepts browser push or records an explicit delegate's outcome.
package capture

import (
	"context"
	"os"
	"time"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Sink           activity.Sink
	Delegate       pushnotifications.Provider
	IncludePayload bool
}

type Provider struct{ config Config }

var _ pushnotifications.Provider = (*Provider)(nil)

func New(config Config) *Provider { return &Provider{config: config} }

func (p *Provider) Configure(config *pushnotifications.VAPIDConfig) error {
	if p.config.Delegate != nil {
		return p.config.Delegate.Configure(config)
	}
	return nil
}

func (p *Provider) GenerateVAPIDKeys() (pushnotifications.VAPIDKeys, error) {
	if p.config.Delegate == nil {
		return pushnotifications.VAPIDKeys{}, pushnotifications.ErrNoVAPIDKeys
	}
	return p.config.Delegate.GenerateVAPIDKeys()
}

func (p *Provider) PublicKey() string {
	if p.config.Delegate != nil {
		if value := p.config.Delegate.PublicKey(); value != "" {
			return value
		}
	}
	return os.Getenv("VAPID_PUBLIC_KEY")
}

func (p *Provider) FetchPublicKey(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if fetch, ok := p.config.Delegate.(pushnotifications.PublicKeyFetcher); ok {
		return fetch.FetchPublicKey(ctx)
	}
	return p.PublicKey(), nil
}

func (p *Provider) Send(ctx context.Context, subscription pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) (pushnotifications.Result, error) {
	if err := ctx.Err(); err != nil {
		return pushnotifications.Result{}, err
	}
	if _, err := pushnotifications.Validate(subscription, payload, options); err != nil {
		return pushnotifications.Result{}, err
	}
	result := pushnotifications.Result{StatusCode: 201, Headers: map[string]string{}}
	var err error
	status := activity.Captured
	if p.config.Delegate != nil {
		result, err = p.config.Delegate.Send(ctx, subscription, payload, options)
		status = activity.Sent
		if err != nil {
			status = activity.Failed
		}
	}
	event := activity.Event{ID: uuid.New(), Type: activity.Push, Status: status,
		Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000Z")}
	event.Result = map[string]int{"statusCode": result.StatusCode}
	if err != nil {
		event.Result = map[string]string{"error": "Push delivery failed."}
	}
	if p.config.IncludePayload {
		event.Recipient, event.Summary = subscription.Endpoint, payload.Title
		// The subscription authentication key belongs only in the push transport.
		subscription.Keys.Auth = ""
		event.Payload = struct {
			Subscription pushnotifications.Subscription `json:"subscription"`
			Payload      pushnotifications.Payload      `json:"payload"`
			Options      *pushnotifications.Options     `json:"options,omitempty"`
		}{subscription, payload, options}
	}
	activity.Record(ctx, p.config.Sink, event)
	return result, err
}

func (p *Provider) SendMany(ctx context.Context, subscriptions []pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) []pushnotifications.BatchResult {
	results := make([]pushnotifications.BatchResult, len(subscriptions))
	for index, subscription := range subscriptions {
		result, err := p.Send(ctx, subscription, payload, options)
		results[index] = pushnotifications.BatchResult{Subscription: subscription, Error: err}
		if err == nil {
			results[index].Result = &result
		}
	}
	return results
}
