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
	"strconv"
	"strings"
	"time"

	sdk "github.com/getsentry/sentry-go"

	"github.com/molecule-dev/molecule/go/bonds/errortracking/internal/report"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/secrets"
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
		{Key: "SENTRY_DSN", Description: "Project client key from Sentry settings", HelpURL: "https://sentry.io/settings/projects/"},
		{Key: "SENTRY_ENVIRONMENT", Description: "Environment attached to Sentry events", Required: new(false), Example: "production"},
		{Key: "SENTRY_TRACES_SAMPLE_RATE", Description: "Sentry trace sampling fraction between zero and one", Required: new(false), Example: "0.1"},
	}
}

func ConfigFromEnv() Config {
	config := Config{DSN: os.Getenv("SENTRY_DSN"), Environment: os.Getenv("SENTRY_ENVIRONMENT")}
	if config.Environment == "" {
		config.Environment = os.Getenv("NODE_ENV")
	}
	if rate, err := strconv.ParseFloat(os.Getenv("SENTRY_TRACES_SAMPLE_RATE"), 64); err == nil && rate >= 0 && rate <= 1 {
		config.TracesSampleRate = rate
	}
	return config
}

type Provider struct {
	client   *sdk.Client
	defaults report.Defaults
}

func (*Provider) String() string     { return "Sentry error tracking provider" }
func (p *Provider) GoString() string { return p.String() }

var _ errortracking.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.DSN == "" {
		return &Provider{}, nil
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
	return &Provider{client: client}, nil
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
	if p.client == nil || ctx.Err() != nil {
		return ""
	}
	err, ok := value.(error)
	if !ok {
		err = errors.New(fmt.Sprint(value))
	}
	return eventID(p.client.CaptureException(err, &sdk.EventHint{Context: ctx}, p.scope(metadata, errortracking.Error)))
}

func (p *Provider) CaptureMessage(ctx context.Context, message string, level errortracking.Level, metadata errortracking.Context) string {
	if p.client == nil || ctx.Err() != nil {
		return ""
	}
	return eventID(p.client.CaptureMessage(message, &sdk.EventHint{Context: ctx}, p.scope(metadata, level)))
}

func eventID(id *sdk.EventID) string {
	if id != nil {
		return string(*id)
	}
	return ""
}

func (p *Provider) SetUser(user *errortracking.User) { p.defaults.SetUser(user) }

func (p *Provider) Flush(ctx context.Context) bool {
	if p.client == nil {
		return true
	}
	if _, deadline := ctx.Deadline(); !deadline {
		bounded, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		ctx = bounded
	}
	return p.client.FlushWithContext(ctx)
}
