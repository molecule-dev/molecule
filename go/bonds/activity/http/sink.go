// Package http posts captured events to an explicitly configured ingest endpoint.
package http

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	nethttp "net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const (
	URLKey   = "MOLECULE_ACTIVITY_URL"
	TokenKey = "MOLECULE_VAULT_TOKEN"
	AppIDKey = "MOLECULE_APP_ID"
)

// SecretDefinitions describes the optional endpoint for configuration reports.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{{
		Key: URLKey, Required: &optional,
		Description: "molecule.dev activity capture URL — Endpoint for captured side effects (emails/SMS/webhooks) in molecule.dev sandboxes. Provisioned automatically in molecule.dev sandboxes.",
	}}
}

type Config struct {
	URL    *string
	Token  *string
	AppID  *string
	Client *nethttp.Client
	Logger logger.Logger
}

type Sink struct {
	config Config
	client nethttp.Client
}

var _ activity.Sink = (*Sink)(nil)

func New(config Config) *Sink {
	client := nethttp.Client{}
	if config.Client != nil {
		client = *config.Client
	}
	client.CheckRedirect = func(*nethttp.Request, []*nethttp.Request) error { return nethttp.ErrUseLastResponse }
	if config.Logger == nil {
		config.Logger = logger.NewProxy(nil, nil)
	}
	return &Sink{config: config, client: client}
}

func configured(value *string, key string) string {
	if value != nil {
		return *value
	}
	return os.Getenv(key)
}

// Enabled reports whether the sink has an endpoint and checks it without I/O.
func Enabled(config Config) (bool, error) {
	endpoint := configured(config.URL, URLKey)
	if endpoint == "" {
		return false, nil
	}
	return true, validateEndpoint(endpoint, configured(config.Token, TokenKey) != "")
}

func validateEndpoint(endpoint string, authenticated bool) error {
	address, err := url.Parse(endpoint)
	if err != nil || address.Hostname() == "" || address.User != nil || address.Fragment != "" || (address.Scheme != "https" && address.Scheme != "http") {
		return errors.New("activity: invalid ingest endpoint")
	}
	host := address.Hostname()
	if ip := net.ParseIP(host); authenticated && address.Scheme == "http" && !strings.EqualFold(host, "localhost") && (ip == nil || !ip.IsLoopback()) {
		return errors.New("activity: authenticated ingest requires HTTPS outside loopback")
	}
	return nil
}

func (s *Sink) log(ctx context.Context, level logger.Level, message string, fields ...logger.Field) {
	defer func() { _ = recover() }()
	s.config.Logger.Log(ctx, level, message, fields...)
}

func (s *Sink) Record(ctx context.Context, event activity.Event) error {
	endpoint := configured(s.config.URL, URLKey)
	if endpoint == "" {
		s.log(ctx, logger.Debug, "[activity] no activity URL configured (MOLECULE_ACTIVITY_URL); skipping POST")
		return nil
	}
	token := configured(s.config.Token, TokenKey)
	if err := validateEndpoint(endpoint, token != ""); err != nil {
		s.log(ctx, logger.Warn, "[activity] invalid activity endpoint")
		return nil
	}
	payload, err := json.Marshal(event)
	if err != nil {
		s.log(ctx, logger.Warn, "[activity] could not encode activity event")
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	request, err := nethttp.NewRequestWithContext(ctx, nethttp.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		s.log(ctx, logger.Warn, "[activity] could not create activity request")
		return nil
	}
	request.Header.Set("Content-Type", "application/json")
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	if app := configured(s.config.AppID, AppIDKey); app != "" {
		request.Header.Set("X-Molecule-App-Id", app)
	}
	response, err := s.client.Do(request)
	if err != nil {
		s.log(ctx, logger.Warn, "[activity] failed to POST activity event")
		return nil
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		s.log(ctx, logger.Warn, "[activity] activity POST failed", logger.Field{Key: "status", Value: response.StatusCode})
	}
	return nil
}
