// Package sentry delivers error tracking events with the Sentry Go SDK.
package sentry

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	sdk "github.com/getsentry/sentry-go"

	"github.com/molecule-dev/molecule/go/bonds/errortracking/internal/report"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type Config struct {
	DSN              string `json:"-"`
	Environment      string
	TracesSampleRate float64
	HTTPClient       *http.Client `json:"-"`
}

func (Config) String() string     { return "Sentry error tracking configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions declares the app's Sentry ingestion and tracing settings.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "SENTRY_DSN", HelpURL: "https://sentry.io/settings/projects/", Required: new(true), Example: "https://examplePublicKey@o0.ingest.sentry.io/0",
			Description: "Sentry DSN — Sentry → Settings → Projects → your project → Client Keys (DSN); copy the DSN. Until it is set the bond is a no-op (no events are sent)."},
		{Key: "SENTRY_ENVIRONMENT", Required: new(false), Example: "production",
			Description: "Sentry environment — Environment tag applied to every event (e.g. production, staging); defaults to NODE_ENV when unset."},
		{Key: "SENTRY_TRACES_SAMPLE_RATE", Required: new(false), Example: "0.1",
			Description: "Sentry traces sample rate — Fraction between 0 and 1 of transactions sampled for performance tracing (e.g. 0.1 = 10%); unset disables tracing."},
	}
}

func ConfigFromEnv() Config {
	config := Config{DSN: os.Getenv("SENTRY_DSN"), Environment: os.Getenv("SENTRY_ENVIRONMENT")}
	if config.Environment == "" {
		config.Environment = os.Getenv("NODE_ENV")
	}
	if rate := validation.QueryNumber(os.Getenv("SENTRY_TRACES_SAMPLE_RATE")); rate >= 0 && rate <= 1 {
		config.TracesSampleRate = rate
	}
	return config
}

type Provider struct {
	client   *sdk.Client
	defaults report.Defaults
	fromEnv  bool
	mu       sync.Mutex
}

func (*Provider) String() string     { return "Sentry error tracking provider" }
func (p *Provider) GoString() string { return p.String() }

var _ errortracking.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	client, err := newClient(config)
	if err != nil {
		return nil, err
	}
	return &Provider{client: client}, nil
}

// NewFromEnv resolves the deployment DSN when the application first captures an
// event or sets a user. An unset DSN keeps reporting disabled.
func NewFromEnv() *Provider { return &Provider{fromEnv: true} }

func newClient(config Config) (*sdk.Client, error) {
	if config.DSN == "" {
		return nil, nil
	}
	if math.IsNaN(config.TracesSampleRate) || config.TracesSampleRate < 0 || config.TracesSampleRate > 1 {
		return nil, errors.New("error tracking sentry: sample rate must be between zero and one")
	}
	address, err := url.Parse(config.DSN)
	if err != nil || address.Hostname() == "" || address.RawQuery != "" || address.ForceQuery || address.Fragment != "" {
		return nil, errors.New("error tracking sentry: invalid DSN")
	}
	host := address.Hostname()
	if address.Scheme != "https" && !(address.Scheme == "http" && (strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback())) {
		return nil, errors.New("error tracking sentry: ingestion requires HTTPS outside loopback")
	}
	transport := http.Client{Timeout: 15 * time.Second}
	if config.HTTPClient != nil {
		transport = *config.HTTPClient
	}
	transport.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	client, err := sdk.NewClient(sdk.ClientOptions{Dsn: config.DSN, Environment: config.Environment, HTTPClient: &transport,
		EnableTracing: config.TracesSampleRate > 0, TracesSampleRate: config.TracesSampleRate})
	if err != nil {
		return nil, errors.New("error tracking sentry: invalid client configuration")
	}
	return client, nil
}

func (p *Provider) activeClient(initialize bool) *sdk.Client {
	if !p.fromEnv {
		return p.client
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if initialize {
		if os.Getenv("SENTRY_DSN") == "" {
			return nil
		}
		if p.client == nil {
			p.client, _ = newClient(ConfigFromEnv())
		}
	}
	return p.client
}

func (p *Provider) scope(metadata errortracking.Context, level errortracking.Level) *sdk.Scope {
	value := p.defaults.Context(metadata)
	scope := sdk.NewScope()
	for key, raw := range value.Tags {
		switch raw.(type) {
		case string, bool, float32, float64, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64:
			scope.SetTag(key, fmt.Sprint(raw))
		}
	}
	if len(value.Extra) != 0 {
		scope.SetContext("details", sdk.Context(value.Extra))
	}
	if value.Request != nil {
		request := value.Request
		scope.SetContext("request", sdk.Context{"method": request.Method, "url": request.URL, "headers": request.Headers, "query": request.Query})
	}
	if u := value.User; u != nil {
		scope.SetUser(sdk.User{ID: u.ID, Email: u.Email, Username: u.Username, IPAddress: u.IPAddress})
	}
	switch level {
	case errortracking.Fatal, errortracking.Error, errortracking.Warning, errortracking.Debug:
		scope.SetLevel(sdk.Level(level))
	default:
		scope.SetLevel(sdk.LevelInfo)
	}
	return scope
}

func (p *Provider) CaptureException(ctx context.Context, value any, metadata errortracking.Context) string {
	if ctx.Err() != nil {
		return ""
	}
	client := p.activeClient(true)
	if client == nil {
		return ""
	}
	err, ok := value.(error)
	if !ok {
		err = errors.New(fmt.Sprint(value))
	}
	return eventID(client.CaptureException(err, &sdk.EventHint{Context: ctx}, p.scope(metadata, errortracking.Error)))
}

func (p *Provider) CaptureMessage(ctx context.Context, message string, level errortracking.Level, metadata errortracking.Context) string {
	if ctx.Err() != nil {
		return ""
	}
	client := p.activeClient(true)
	if client == nil {
		return ""
	}
	return eventID(client.CaptureMessage(message, &sdk.EventHint{Context: ctx}, p.scope(metadata, level)))
}

func eventID(id *sdk.EventID) string {
	if id != nil {
		return string(*id)
	}
	return ""
}

func (p *Provider) SetUser(user *errortracking.User) {
	if p.activeClient(true) != nil {
		p.defaults.SetUser(user)
	}
}

func (p *Provider) Flush(ctx context.Context) bool {
	client := p.activeClient(false)
	if client == nil {
		return true
	}
	if _, deadline := ctx.Deadline(); !deadline {
		bounded, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		ctx = bounded
	}
	return client.FlushWithContext(ctx)
}
