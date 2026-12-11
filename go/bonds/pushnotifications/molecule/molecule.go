// Package molecule sends browser notifications using a hosted VAPID identity.
package molecule

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"errors"
	"net/http"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/internal/moleculewire"
)

type Config = moleculewire.Config
type ServiceError = moleculewire.Error

const (
	DefaultServicesURL = moleculewire.DefaultServicesURL
	MaxPayloadBytes    = pushnotifications.MaxPayloadBytes
	MaxKeyBytes        = pushnotifications.MaxKeyBytes
	MaxEndpointBytes   = pushnotifications.MaxEndpointBytes
)

type Provider struct {
	transport moleculewire.Transport
	mu        sync.RWMutex
	public    string
	fetch     singleflight.Group
}

var _ pushnotifications.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	transport, err := moleculewire.New(config, 15*time.Second, 1<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{transport: transport}, nil
}

func (*Provider) Name() string { return "molecule" }

func (*Provider) Configure(config *pushnotifications.VAPIDConfig) error {
	if config != nil {
		return pushnotifications.ErrNoVAPIDKeys
	}
	return nil
}

func (*Provider) GenerateVAPIDKeys() (pushnotifications.VAPIDKeys, error) {
	return pushnotifications.VAPIDKeys{}, pushnotifications.ErrNoVAPIDKeys
}

func (p *Provider) Send(ctx context.Context, subscription pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) (pushnotifications.Result, error) {
	if _, err := pushnotifications.Validate(subscription, payload, options); err != nil {
		if errors.Is(err, pushnotifications.ErrTooLarge) {
			return pushnotifications.Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, ErrorKey: "hostedServices.error.inputTooLarge"}
		}
		return pushnotifications.Result{}, moleculewire.InvalidInput()
	}
	result, err := moleculewire.Post[pushnotifications.Result](ctx, p.transport, "/push/send", struct {
		Subscription pushnotifications.Subscription `json:"subscription"`
		Payload      pushnotifications.Payload      `json:"payload"`
		Options      *pushnotifications.Options     `json:"options,omitempty"`
	}{subscription, payload, options})
	if err != nil {
		return pushnotifications.Result{}, err
	}
	if result.StatusCode < 100 || result.StatusCode > 599 {
		return pushnotifications.Result{}, moleculewire.UpstreamError()
	}
	if result.StatusCode < 200 || result.StatusCode > 299 {
		return pushnotifications.Result{}, &pushnotifications.DeliveryError{Result: result}
	}
	return result, nil
}

func (p *Provider) SendMany(ctx context.Context, subscriptions []pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) []pushnotifications.BatchResult {
	return pushnotifications.SendMany(ctx, p, subscriptions, payload, options)
}

func (p *Provider) PublicKey() string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.public
}

func (p *Provider) FetchPublicKey(ctx context.Context) (string, error) {
	if key := p.PublicKey(); key != "" {
		return key, nil
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	wait := p.fetch.DoChan("vapid", func() (any, error) {
		if key := p.PublicKey(); key != "" {
			return key, nil
		}
		bounded, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.transport.Timeout())
		defer cancel()
		result, err := moleculewire.Post[struct {
			PublicKey string `json:"publicKey"`
		}](bounded, p.transport, "/push/vapid-key", struct{}{})
		if err != nil {
			return "", err
		}
		raw, err := base64.RawURLEncoding.DecodeString(result.PublicKey)
		if err != nil {
			return "", moleculewire.UpstreamError()
		}
		if _, err := ecdh.P256().NewPublicKey(raw); err != nil {
			return "", moleculewire.UpstreamError()
		}
		p.mu.Lock()
		p.public = result.PublicKey
		p.mu.Unlock()
		return result.PublicKey, nil
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case result := <-wait:
		if result.Err != nil {
			return "", result.Err
		}
		return result.Val.(string), nil
	}
}
