// Package webpush sends RFC 8291 encrypted notifications with an application VAPID key.
package webpush

import (
	"bytes"
	"cmp"
	"context"
	"crypto/ecdh"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	native "github.com/SherClockHolmes/webpush-go"

	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

type Config struct {
	VAPID   *pushnotifications.VAPIDConfig `json:"-"`
	Timeout time.Duration
	// AllowPrivateTargets accepts trusted TLS fixtures and operator-managed endpoints.
	AllowPrivateTargets bool
	Roots               *x509.CertPool
}

func (Config) String() string     { return "Web Push provider configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions declares the application's VAPID keys and contact address.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "VAPID_PUBLIC_KEY", Description: "Web Push public signing key for browser subscriptions"},
		{Key: "VAPID_PRIVATE_KEY", Description: "Web Push private key matching the public signing key"},
		{Key: "VAPID_EMAIL", Description: "Web Push contact address sent to push services", Example: "mailto:you@example.com"},
	}
}

type Provider struct {
	client *http.Client
	mu     sync.RWMutex
	vapid  pushnotifications.VAPIDConfig
}

func (*Provider) String() string     { return "Web Push provider" }
func (p *Provider) GoString() string { return p.String() }

var _ pushnotifications.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Timeout == 0 {
		config.Timeout = 10 * time.Second
	}
	if config.Timeout < 0 {
		return nil, errors.New("web push: invalid timeout")
	}
	dialer := &net.Dialer{Timeout: min(config.Timeout, 5*time.Second)}
	dial := dialer.DialContext
	if !config.AllowPrivateTargets {
		dial = publicnet.Dial(net.DefaultResolver, dial)
	}
	wire := &http.Transport{DialContext: dial, MaxResponseHeaderBytes: 32 << 10,
		ForceAttemptHTTP2: true, TLSHandshakeTimeout: min(config.Timeout, 5*time.Second)}
	if config.Roots != nil {
		wire.TLSClientConfig = &tls.Config{RootCAs: config.Roots.Clone(), MinVersion: tls.VersionTLS12}
	}
	provider := &Provider{client: &http.Client{Transport: wire, Timeout: config.Timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	if config.VAPID != nil {
		if err := provider.Configure(config.VAPID); err != nil {
			return nil, err
		}
	}
	return provider, nil
}

func (p *Provider) Configure(input *pushnotifications.VAPIDConfig) error {
	config := environment()
	if input != nil {
		config.Subject = cmp.Or(input.Subject, config.Subject)
		config.PublicKey = cmp.Or(input.PublicKey, config.PublicKey)
		config.PrivateKey = cmp.Or(input.PrivateKey, config.PrivateKey)
	}
	valid, err := validateVAPID(config)
	if err != nil {
		return err
	}
	p.mu.Lock()
	p.vapid = valid
	p.mu.Unlock()
	return nil
}

func validateVAPID(config pushnotifications.VAPIDConfig) (pushnotifications.VAPIDConfig, error) {
	if config.Subject == "" || config.PrivateKey == "" || config.PublicKey == "" {
		return pushnotifications.VAPIDConfig{}, pushnotifications.ErrNoVAPIDKeys
	}
	subject, mailto := strings.CutPrefix(config.Subject, "mailto:")
	config.Subject = subject
	if strings.ContainsAny(config.Subject, "?#") {
		return pushnotifications.VAPIDConfig{}, pushnotifications.ErrInvalid
	}
	if !mailto && strings.HasPrefix(config.Subject, "https:") {
		address, err := url.Parse(config.Subject)
		if err != nil || address.Hostname() == "" || address.User != nil {
			return pushnotifications.VAPIDConfig{}, pushnotifications.ErrInvalid
		}
	} else {
		parsed, err := mail.ParseAddress(config.Subject)
		if err != nil || parsed.Address != config.Subject {
			return pushnotifications.VAPIDConfig{}, pushnotifications.ErrInvalid
		}
	}
	secret, err := decode(config.PrivateKey)
	if err != nil || len(secret) == 0 || len(secret) > 32 {
		return pushnotifications.VAPIDConfig{}, pushnotifications.ErrInvalid
	}
	padded := make([]byte, 32)
	copy(padded[32-len(secret):], secret)
	private, err := ecdh.P256().NewPrivateKey(padded)
	if err != nil {
		return pushnotifications.VAPIDConfig{}, pushnotifications.ErrInvalid
	}
	public, err := decode(config.PublicKey)
	if err != nil || !bytes.Equal(public, private.PublicKey().Bytes()) {
		return pushnotifications.VAPIDConfig{}, pushnotifications.ErrInvalid
	}
	config.PrivateKey = base64.RawURLEncoding.EncodeToString(padded)
	config.PublicKey = base64.RawURLEncoding.EncodeToString(public)
	return config, nil
}

func (p *Provider) Send(ctx context.Context, subscription pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) (pushnotifications.Result, error) {
	body, err := pushnotifications.Validate(subscription, payload, options)
	if err != nil {
		return pushnotifications.Result{}, err
	}
	public, err := decode(subscription.Keys.P256DH)
	if err != nil {
		return pushnotifications.Result{}, pushnotifications.ErrInvalid
	}
	if _, err := ecdh.P256().NewPublicKey(public); err != nil {
		return pushnotifications.Result{}, pushnotifications.ErrInvalid
	}
	auth, err := decode(subscription.Keys.Auth)
	if err != nil || len(auth) != 16 {
		return pushnotifications.Result{}, pushnotifications.ErrInvalid
	}
	identity, err := p.identity()
	if err != nil {
		return pushnotifications.Result{}, err
	}
	settings := native.Options{HTTPClient: p.client, Subscriber: identity.Subject, VAPIDPublicKey: identity.PublicKey,
		VAPIDPrivateKey: identity.PrivateKey, TTL: 28 * 86400}
	if options != nil {
		settings.Topic = options.Topic
		settings.Urgency = native.Urgency(options.Urgency)
		if options.TTL != nil {
			settings.TTL = *options.TTL
		}
	}
	response, err := native.SendNotificationWithContext(ctx, body, &native.Subscription{Endpoint: subscription.Endpoint,
		Keys: native.Keys{P256dh: base64.RawURLEncoding.EncodeToString(public), Auth: base64.RawURLEncoding.EncodeToString(auth)}}, &settings)
	if err != nil {
		if ctx.Err() != nil {
			return pushnotifications.Result{}, ctx.Err()
		}
		return pushnotifications.Result{}, errors.New("web push: notification request failed")
	}
	defer response.Body.Close()
	content, err := io.ReadAll(io.LimitReader(response.Body, 32<<10))
	if err != nil {
		content = nil
	}
	headers := make(map[string]string, len(response.Header))
	for key, values := range response.Header {
		headers[strings.ToLower(key)] = strings.Join(values, ", ")
	}
	out := pushnotifications.Result{StatusCode: response.StatusCode, Body: string(content), Headers: headers}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return pushnotifications.Result{}, &pushnotifications.DeliveryError{Result: out}
	}
	return out, nil
}

func (p *Provider) SendMany(ctx context.Context, subscriptions []pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) []pushnotifications.BatchResult {
	return pushnotifications.SendMany(ctx, p, subscriptions, payload, options)
}

func (p *Provider) GenerateVAPIDKeys() (pushnotifications.VAPIDKeys, error) {
	private, public, err := native.GenerateVAPIDKeys()
	if err != nil {
		return pushnotifications.VAPIDKeys{}, errors.New("web push: VAPID key generation failed")
	}
	return pushnotifications.VAPIDKeys{PrivateKey: private, PublicKey: public}, nil
}

func (p *Provider) PublicKey() string {
	p.mu.RLock()
	public := p.vapid.PublicKey
	p.mu.RUnlock()
	if public == "" {
		public = os.Getenv("VAPID_PUBLIC_KEY")
	}
	return public
}

func (p *Provider) identity() (pushnotifications.VAPIDConfig, error) {
	p.mu.RLock()
	config := p.vapid
	p.mu.RUnlock()
	if config.PublicKey != "" {
		return config, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.vapid.PublicKey != "" {
		return p.vapid, nil
	}
	config, err := validateVAPID(environment())
	if err == nil {
		p.vapid = config
	}
	return config, err
}

func environment() pushnotifications.VAPIDConfig {
	return pushnotifications.VAPIDConfig{Subject: os.Getenv("VAPID_EMAIL"),
		VAPIDKeys: pushnotifications.VAPIDKeys{PublicKey: os.Getenv("VAPID_PUBLIC_KEY"), PrivateKey: os.Getenv("VAPID_PRIVATE_KEY")}}
}

func decode(key string) ([]byte, error) {
	for _, encoding := range []*base64.Encoding{base64.RawURLEncoding, base64.URLEncoding, base64.RawStdEncoding, base64.StdEncoding} {
		if decoded, err := encoding.DecodeString(key); err == nil {
			return decoded, nil
		}
	}
	return nil, pushnotifications.ErrInvalid
}
