// Package amadeuswire shares bounded OAuth and HTTP behavior across Amadeus bonds.
package amadeuswire

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"golang.org/x/sync/singleflight"
)

const (
	SandboxURL         = "https://test.api.amadeus.com"
	ProductionURL      = "https://api.amadeus.com"
	MissingCredentials = "MISSING_CREDENTIALS"
	RateLimited        = "RATE_LIMITED"
	UpstreamError      = "UPSTREAM_ERROR"
)

type Config struct {
	ClientID      string `json:"-"`
	ClientSecret  string `json:"-"`
	BaseURL       string `json:"-"`
	UseProduction *bool
	Timeout       time.Duration
	TokenSkew     time.Duration
	Client        httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Amadeus API configuration" }
func (c Config) GoString() string { return c.String() }

func SecretDefinitions() []secrets.Definition {
	const portal = "https://developers.amadeus.com/my-apps"
	required := true
	return []secrets.Definition{
		{Key: "AMADEUS_CLIENT_ID", Description: "Amadeus API key — Create an app in Amadeus for Developers (Self-Service) and copy the API Key.", HelpURL: portal, Required: &required},
		{Key: "AMADEUS_CLIENT_SECRET", Description: "Amadeus API secret — Copy the API Secret from your Amadeus app page.", HelpURL: portal, Required: &required},
	}
}

type Error struct {
	Code       string
	Status     int
	RetryAfter time.Duration
}

func (e *Error) Error() string {
	if e.Status == 0 {
		return "amadeus: " + e.Code
	}
	return fmt.Sprintf("amadeus: %s (HTTP %d)", e.Code, e.Status)
}

type Client struct {
	config Config
	token  atomic.Pointer[accessToken]
	flight singleflight.Group
}

func (*Client) String() string     { return "Amadeus API client" }
func (c *Client) GoString() string { return c.String() }

type accessToken struct {
	value   string
	expires time.Time
}

func New(config Config) (*Client, error) {
	if config.BaseURL == "" && config.UseProduction == nil {
		config.BaseURL = os.Getenv("AMADEUS_BASE_URL")
	}
	if config.BaseURL == "" {
		production := strings.EqualFold(os.Getenv("AMADEUS_USE_PRODUCTION"), "true")
		if config.UseProduction != nil {
			production = *config.UseProduction
		}
		config.BaseURL = SandboxURL
		if production {
			config.BaseURL = ProductionURL
		}
	}
	var err error
	config.BaseURL, err = hostedwire.BaseURL(config.BaseURL)
	if err != nil {
		return nil, err
	}
	if config.Client == nil && (config.BaseURL == SandboxURL || config.BaseURL == ProductionURL) {
		if config.ClientID == "" {
			config.ClientID = os.Getenv("AMADEUS_CLIENT_ID")
		}
		if config.ClientSecret == "" {
			config.ClientSecret = os.Getenv("AMADEUS_CLIENT_SECRET")
		}
	}
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.TokenSkew == 0 {
		config.TokenSkew = 30 * time.Second
	}
	if config.Timeout < 0 || config.TokenSkew < 0 {
		return nil, errors.New("amadeus: timeout and token skew must be positive")
	}
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: config.BaseURL, Timeout: config.Timeout, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	return &Client{config: config}, nil
}

func (c *Client) authorization(ctx context.Context) (*accessToken, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.config.ClientID == "" || c.config.ClientSecret == "" {
		return nil, &Error{Code: MissingCredentials}
	}
	if token := c.token.Load(); token != nil && time.Now().Before(token.expires) {
		return token, nil
	}
	result := c.flight.DoChan("access-token", func() (any, error) {
		if token := c.token.Load(); token != nil && time.Now().Before(token.expires) {
			return token, nil
		}
		// A refresh serves every waiter. Bound its lifetime independently of
		// whichever caller first needed the token.
		refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), c.config.Timeout)
		defer cancel()
		body := url.Values{"grant_type": {"client_credentials"}, "client_id": {c.config.ClientID}, "client_secret": {c.config.ClientSecret}}
		now := time.Now()
		data, response, err := httpclient.JSON[struct {
			Value     string `json:"access_token"`
			ExpiresIn int64  `json:"expires_in"`
			Type      string `json:"token_type"`
		}](refreshCtx, c.config.Client, httpclient.Request{Method: http.MethodPost, URL: c.config.BaseURL + "/v1/security/oauth2/token", Timeout: c.config.Timeout,
			Header: http.Header{"Content-Type": {"application/x-www-form-urlencoded"}, "Accept": {"application/json"}}, Body: body.Encode()})
		if failure := classify(refreshCtx, response, err); failure != nil {
			return nil, failure
		}
		if data.Value == "" || len(data.Value) > 8192 || strings.ContainsAny(data.Value, "\r\n") ||
			data.ExpiresIn < 1 || data.ExpiresIn > 7*24*60*60 || data.Type != "" && !strings.EqualFold(data.Type, "Bearer") {
			return nil, &Error{Code: UpstreamError, Status: http.StatusBadGateway}
		}
		lifetime := time.Duration(data.ExpiresIn) * time.Second
		margin := min(c.config.TokenSkew, lifetime/4)
		token := &accessToken{value: data.Value, expires: now.Add(lifetime - margin)}
		c.token.Store(token)
		return token, nil
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case completed := <-result:
		if completed.Err != nil {
			return nil, completed.Err
		}
		return completed.Val.(*accessToken), nil
	}
}

func Request[T any](ctx context.Context, c *Client, method, path string, query url.Values, body any) (T, error) {
	var zero T
	if path == "" || !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") || strings.ContainsAny(path, "?#") {
		return zero, errors.New("amadeus: invalid API path")
	}
	for attempt := range 2 {
		token, err := c.authorization(ctx)
		if err != nil {
			return zero, err
		}
		if err := ctx.Err(); err != nil {
			return zero, err
		}
		header := http.Header{"Accept": {"application/json"}, "Authorization": {"Bearer " + token.value}}
		if body != nil {
			header.Set("Content-Type", "application/vnd.amadeus+json")
		}
		data, response, err := httpclient.JSON[T](ctx, c.config.Client, httpclient.Request{Method: method, URL: c.config.BaseURL + path,
			Header: header, Query: query, Body: body, Timeout: c.config.Timeout})
		if response.Status == http.StatusUnauthorized && attempt == 0 && ctx.Err() == nil {
			c.token.CompareAndSwap(token, nil)
			continue
		}
		if failure := classify(ctx, response, err); failure != nil {
			return zero, failure
		}
		return data, nil
	}
	return zero, &Error{Code: UpstreamError, Status: http.StatusUnauthorized}
}

func classify(ctx context.Context, response httpclient.Response, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	status := response.Status
	if status == http.StatusTooManyRequests {
		return &Error{Code: RateLimited, Status: status, RetryAfter: retryAfter(response.Header.Get("Retry-After"))}
	}
	if status < 200 || status > 299 || err != nil {
		if status == 0 || status >= 200 && status < 300 {
			status = http.StatusBadGateway
		}
		return &Error{Code: UpstreamError, Status: status}
	}
	return nil
}

func retryAfter(value string) time.Duration {
	if seconds, err := strconv.ParseInt(strings.TrimSpace(value), 10, 32); err == nil && seconds >= 0 {
		return time.Duration(seconds) * time.Second
	}
	if resume, err := http.ParseTime(value); err == nil {
		return max(0, time.Until(resume))
	}
	return 0
}
