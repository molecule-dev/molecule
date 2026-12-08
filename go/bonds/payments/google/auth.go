// Package google verifies Google Play purchases with Android Publisher v3.
package google

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultAPIBaseURL = "https://androidpublisher.googleapis.com/androidpublisher/v3"
	DefaultTokenURL   = "https://oauth2.googleapis.com/token"
	PublisherScope    = "https://www.googleapis.com/auth/androidpublisher"
)

var (
	ErrUpstream = errors.New("Google Play: upstream request failed")
	packageName = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$`)
)

type Config struct {
	ServiceAccountJSON []byte
	PackageName        string
	APIBaseURL         string
	TokenURL           string
	Timeout            time.Duration
	HTTP               httpclient.Client
	Clock              func() time.Time
	AllowTestPurchases bool
	// AuthenticatePush must verify Pub/Sub sender identity and audience before accepting the body.
	AuthenticatePush func(context.Context, http.Header) error
}

type Provider struct {
	config Config
	wire   vendorwire.Transport
	token  vendorwire.Endpoint
	mu     sync.Mutex
	access accessToken
}

type accessToken struct {
	credential [32]byte
	value      string
	expires    time.Time
}

type Failure struct {
	Status int
	Cause  error
}

func (e *Failure) Error() string { return fmt.Sprintf("%s (HTTP %d)", e.Cause, e.Status) }
func (e *Failure) Unwrap() error { return e.Cause }

func New(config Config) (*Provider, error) {
	if config.APIBaseURL == "" {
		config.APIBaseURL = DefaultAPIBaseURL
	}
	if config.TokenURL == "" {
		config.TokenURL = DefaultTokenURL
	}
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	if config.HTTP == nil {
		var err error
		config.HTTP, err = nethttp.New(nethttp.Config{Timeout: config.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return nil, payments.ErrProviderConfig
		}
	}
	wire, err := vendorwire.New(config.APIBaseURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, payments.ErrProviderConfig
	}
	token, err := vendorwire.NewEndpoint(config.TokenURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, payments.ErrProviderConfig
	}
	config.ServiceAccountJSON = append([]byte(nil), config.ServiceAccountJSON...)
	return &Provider{config: config, wire: wire, token: token}, nil
}

func (*Provider) String() string     { return "Google Play payments provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) application() (string, error) {
	value := p.config.PackageName
	if value == "" {
		value = os.Getenv("GOOGLE_PLAY_PACKAGE_NAME")
	}
	if value == "" {
		return "", payments.MissingConfiguration("GOOGLE_PLAY_PACKAGE_NAME", "payments")
	}
	if !packageName.MatchString(value) || len(value) > 255 {
		return "", payments.ErrProviderConfig
	}
	return value, nil
}

func (p *Provider) bearerToken(ctx context.Context) (string, error) {
	raw := p.config.ServiceAccountJSON
	if len(raw) == 0 {
		raw = []byte(os.Getenv("GOOGLE_API_SERVICE_KEY_OBJECT"))
	}
	if len(raw) == 0 {
		return "", payments.MissingConfiguration("GOOGLE_API_SERVICE_KEY_OBJECT", "payments")
	}
	if len(raw) > 128<<10 {
		return "", payments.ErrProviderConfig
	}
	key := sha256.Sum256(raw)
	now := p.config.Clock()
	p.mu.Lock()
	previous := p.access
	p.mu.Unlock()
	if previous.credential == key && now.Add(time.Minute).Before(previous.expires) {
		return previous.value, nil
	}
	var service struct {
		Type       string `json:"type"`
		Email      string `json:"client_email"`
		PrivateKey string `json:"private_key"`
		KeyID      string `json:"private_key_id"`
	}
	if json.Unmarshal(raw, &service) != nil || service.Type != "service_account" || !strings.Contains(service.Email, "@") ||
		strings.ContainsAny(service.Email, "\r\n\x00 ") {
		return "", payments.ErrProviderConfig
	}
	privateKey, err := jwt.ParseRSAPrivateKeyFromPEM([]byte(service.PrivateKey))
	if err != nil || privateKey.N.BitLen() < 2048 {
		return "", payments.ErrProviderConfig
	}
	assertion := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"iss": service.Email, "aud": p.config.TokenURL, "scope": PublisherScope,
		"iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
	})
	if service.KeyID != "" {
		assertion.Header["kid"] = service.KeyID
	}
	signed, err := assertion.SignedString(privateKey)
	if err != nil {
		return "", payments.ErrProviderConfig
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {signed}}
	response, err := p.token.Do(ctx, httpclient.Request{Method: http.MethodPost, Body: form.Encode(),
		Header: http.Header{"Content-Type": {"application/x-www-form-urlencoded"}, "Accept": {"application/json"}}})
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		failure := ErrUpstream
		if response.Status == http.StatusBadRequest || response.Status == http.StatusUnauthorized || response.Status == http.StatusForbidden {
			failure = payments.ErrProviderConfig
		}
		return "", &Failure{Status: response.Status, Cause: failure}
	}
	var grant struct {
		Token  string `json:"access_token"`
		Type   string `json:"token_type"`
		Expiry int64  `json:"expires_in"`
	}
	if json.Unmarshal(response.Body, &grant) != nil || grant.Token == "" || strings.ContainsAny(grant.Token, " \r\n\t\x00") ||
		!strings.EqualFold(grant.Type, "Bearer") || grant.Expiry <= 0 || grant.Expiry > 86400 {
		return "", &Failure{Status: response.Status, Cause: ErrUpstream}
	}
	p.mu.Lock()
	p.access = accessToken{credential: key, value: grant.Token, expires: now.Add(time.Duration(grant.Expiry) * time.Second)}
	p.mu.Unlock()
	return grant.Token, nil
}

func (p *Provider) ProbeToken(ctx context.Context) error {
	_, err := p.bearerToken(ctx)
	return err
}

// ProbePublisher checks access to the configured catalog without buying anything.
func (p *Provider) ProbePublisher(ctx context.Context) error {
	app, err := p.application()
	if err != nil {
		return err
	}
	_, err = p.request(ctx, http.MethodGet, "/applications/"+app+"/subscriptions", url.Values{"pageSize": {"1"}}, nil)
	return err
}

func (p *Provider) request(ctx context.Context, method, path string, query url.Values, body any) ([]byte, error) {
	token, err := p.bearerToken(ctx)
	if err != nil {
		return nil, err
	}
	response, err := p.wire.Do(ctx, httpclient.Request{Method: method, URL: path, Query: query, Body: body,
		Header: http.Header{"Authorization": {"Bearer " + token}, "Accept": {"application/json"}}})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		cause := ErrUpstream
		if response.Status == http.StatusBadRequest || response.Status == http.StatusNotFound || response.Status == http.StatusGone {
			cause = payments.ErrInvalidProof
		} else if response.Status == http.StatusForbidden || response.Status == http.StatusUnauthorized {
			cause = payments.ErrProviderConfig
		}
		return nil, &Failure{Status: response.Status, Cause: cause}
	}
	return response.Body, nil
}
