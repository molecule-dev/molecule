// Package calendarwire shares OAuth and date handling across calendar bonds.
package calendarwire

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/calendar"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	ClientID, ClientSecret string
	APIBaseURL, TokenURL   string
	Scope                  string
	Timeout                time.Duration
	Client                 httpclient.Client
}

type Client struct {
	config      Config
	environment string
	api         vendorwire.Transport
	token       vendorwire.Endpoint
	refreshes   singleflight.Group
}

type Failure struct {
	Status int
	Cause  error
}

func (e *Failure) Error() string { return fmt.Sprintf("%s (HTTP %d)", e.Cause, e.Status) }
func (e *Failure) Unwrap() error { return e.Cause }

func New(config Config, environment string) (*Client, error) {
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.Client == nil {
		var err error
		config.Client, err = nethttp.New(nethttp.Config{Timeout: config.Timeout, MaxResponseBytes: 8 << 20, RejectRedirects: true})
		if err != nil {
			return nil, calendar.ErrInput
		}
	}
	api, err := vendorwire.New(config.APIBaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, calendar.ErrInput
	}
	token, err := vendorwire.NewEndpoint(config.TokenURL, config.Timeout, config.Client)
	if err != nil {
		return nil, calendar.ErrInput
	}
	return &Client{config: config, environment: environment, api: api, token: token}, nil
}

func (*Client) String() string     { return "calendar HTTP client" }
func (c *Client) GoString() string { return c.String() }

func (c *Client) tokenRequest(ctx context.Context, refresh string) (httpclient.Response, error) {
	id, secret := c.config.ClientID, c.config.ClientSecret
	idKey, secretKey := c.environment+"_CLIENT_ID", c.environment+"_CLIENT_SECRET"
	if id == "" {
		id = os.Getenv(idKey)
	}
	if secret == "" {
		secret = os.Getenv(secretKey)
	}
	if strings.TrimSpace(id) == "" {
		return httpclient.Response{}, secrets.New(nil).NotConfigured(idKey, "calendar credential refresh")
	}
	if strings.TrimSpace(secret) == "" {
		return httpclient.Response{}, secrets.New(nil).NotConfigured(secretKey, "calendar credential refresh")
	}
	values := url.Values{"client_id": {id}, "client_secret": {secret}, "grant_type": {"refresh_token"}, "refresh_token": {refresh}}
	if c.config.Scope != "" {
		values.Set("scope", c.config.Scope)
	}
	return c.token.Do(ctx, httpclient.Request{Method: http.MethodPost, Body: values.Encode(), Header: http.Header{
		"Content-Type": {"application/x-www-form-urlencoded"}, "Accept": {"application/json"},
	}})
}

// ProbeClient exercises client authentication using a deliberately invalid grant.
// It receives no user authorization and performs no calendar operation.
func (c *Client) ProbeClient(ctx context.Context) error {
	response, err := c.tokenRequest(ctx, "go-credential-probe-no-user-grant")
	if err != nil {
		var tokenError struct{ Error string }
		if response.Status == http.StatusBadRequest && json.Unmarshal(response.Body, &tokenError) == nil && tokenError.Error == "invalid_grant" {
			return nil
		}
		var configError *secrets.ConfigError
		if errors.As(err, &configError) {
			return err
		}
	}
	return &Failure{Status: response.Status, Cause: calendar.ErrToken}
}

func (c *Client) refresh(ctx context.Context, credentials calendar.Credentials) (calendar.Credentials, error) {
	if strings.TrimSpace(credentials.RefreshToken) == "" || len(credentials.RefreshToken) > 65536 {
		return calendar.Credentials{}, calendar.ErrToken
	}
	key := sha256.Sum256([]byte(credentials.RefreshToken))
	completed := c.refreshes.DoChan(string(key[:]), func() (any, error) {
		refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), c.config.Timeout)
		defer cancel()
		response, err := c.tokenRequest(refreshCtx, credentials.RefreshToken)
		if err != nil {
			var configError *secrets.ConfigError
			if errors.As(err, &configError) {
				return calendar.Credentials{}, err
			}
			return calendar.Credentials{}, &Failure{Status: response.Status, Cause: calendar.ErrToken}
		}
		var token struct {
			Access  string `json:"access_token"`
			Refresh string `json:"refresh_token"`
			Expires *int64 `json:"expires_in"`
		}
		if json.Unmarshal(response.Body, &token) != nil || !validAccessToken(token.Access) {
			return calendar.Credentials{}, calendar.ErrToken
		}
		result := calendar.Credentials{AccessToken: token.Access, RefreshToken: credentials.RefreshToken}
		if token.Refresh != "" {
			result.RefreshToken = token.Refresh
		}
		now := time.Now().UnixMilli()
		if token.Expires != nil && *token.Expires >= 0 && *token.Expires < (1<<63-1-now)/1000 {
			at := now + *token.Expires*1000
			result.ExpiresAt = &at
		}
		return result, nil
	})
	select {
	case <-ctx.Done():
		return calendar.Credentials{}, ctx.Err()
	case result := <-completed:
		if result.Err != nil {
			return calendar.Credentials{}, result.Err
		}
		return result.Val.(calendar.Credentials), nil
	}
}

func validAccessToken(value string) bool {
	return value != "" && len(value) <= 65536 && !strings.ContainsAny(value, " \t\r\n\x00")
}

// Request refreshes expired credentials and retries only a rejected authorization.
// Any rotated credentials accompany the result even if the operation then fails.
func Request[T any](ctx context.Context, client *Client, credentials calendar.Credentials, request httpclient.Request) (calendar.Result[T], error) {
	var result calendar.Result[T]
	if err := ctx.Err(); err != nil {
		return result, err
	}
	refresh := func() error {
		updated, err := client.refresh(ctx, credentials)
		if err == nil {
			credentials, result.Credentials = updated, &updated
		}
		return err
	}
	if credentials.AccessToken == "" || credentials.ExpiresAt != nil && *credentials.ExpiresAt <= time.Now().UnixMilli() {
		if err := refresh(); err != nil {
			return result, err
		}
	}
	if !validAccessToken(credentials.AccessToken) {
		return result, calendar.ErrInput
	}
	request.Header = request.Header.Clone()
	if request.Header == nil {
		request.Header = make(http.Header)
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Authorization", "Bearer "+credentials.AccessToken)
	response, err := client.api.Do(ctx, request)
	if err != nil && response.Status == http.StatusUnauthorized && result.Credentials == nil {
		if err := refresh(); err != nil {
			return result, err
		}
		request.Header.Set("Authorization", "Bearer "+credentials.AccessToken)
		response, err = client.api.Do(ctx, request)
	}
	if err != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return result, &Failure{Status: response.Status, Cause: calendar.ErrUpstream}
	}
	if request.Method != http.MethodDelete && json.Unmarshal(response.Body, &result.Data) != nil {
		return result, &Failure{Status: response.Status, Cause: calendar.ErrResponse}
	}
	return result, nil
}

// Segment escapes one opaque provider identifier without creating path segments.
func Segment(id string) (string, error) {
	if id == "" || len(id) > 4096 || id == "." || id == ".." || strings.ContainsAny(id, "\x00\r\n\\") {
		return "", calendar.ErrInput
	}
	return strings.ReplaceAll(url.QueryEscape(id), "+", "%20"), nil
}
