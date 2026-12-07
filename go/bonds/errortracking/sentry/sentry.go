// Package sentry delivers error tracking events with the Sentry Go SDK.
package sentry

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"strconv"
	"time"

	sdk "github.com/getsentry/sentry-go"

	"github.com/molecule-dev/molecule/go/bonds/errortracking/internal/report"
	"github.com/molecule-dev/molecule/go/core/errortracking"
)

type Config struct {
	DSN              string
	Environment      string
	TracesSampleRate float64
	HTTPClient       *http.Client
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

var _ errortracking.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.DSN == "" {
		return &Provider{}, nil
	}
	if math.IsNaN(config.TracesSampleRate) || config.TracesSampleRate < 0 || config.TracesSampleRate > 1 {
		return nil, errors.New("error tracking sentry: sample rate must be between zero and one")
	}
	client, err := sdk.NewClient(sdk.ClientOptions{Dsn: config.DSN, Environment: config.Environment, HTTPClient: config.HTTPClient,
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
