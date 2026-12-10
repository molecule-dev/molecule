// Package oauthwire implements the shared OAuth authorization exchange transport.
package oauthwire

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
)

var ErrConfiguration = errors.New("oauth: client configuration is incomplete")
var ErrUpstream = errors.New("oauth: provider request failed")
var errTokenResponse = errors.New("oauth: provider returned an invalid token response")

// Config holds provider endpoints and credentials after environment resolution.
type Config struct {
	ClientID, ClientSecret string
	AuthorizeURL, TokenURL string
	ProfileURL, Scopes     string
	DefaultRedirectURI     string
	TokenBasicAuth         bool
	WithoutPKCE            bool
	ImplicitGrantType      bool
	RejectGrant            func(status int, body []byte) bool
	TokenError             func(status int, body []byte) error
	Timeout                time.Duration
	Client                 httpclient.Client
}

// Client handles authorization URLs and signed-in vendor HTTP requests.
type Client struct{ config Config }

func New(config Config) (Client, error) {
	for _, endpoint := range []string{config.AuthorizeURL, config.TokenURL, config.ProfileURL} {
		if !ValidEndpoint(endpoint) {
			return Client{}, errors.New("oauth: invalid provider URL")
		}
	}
	if config.Client == nil {
		timeout := config.Timeout
		if timeout == 0 {
			timeout = 10 * time.Second
		}
		client, err := nethttp.New(nethttp.Config{Timeout: timeout, MaxResponseBytes: 512 << 10, RejectRedirects: true})
		if err != nil {
			return Client{}, err
		}
		config.Client = client
	}
	return Client{config}, nil
}

func EnvOr(supplied, binding, fallback string) string {
	if supplied != "" {
		return supplied
	}
	if environment := os.Getenv(binding); environment != "" {
		return environment
	}
	return fallback
}

func ValidEndpoint(raw string) bool {
	parameter, err := url.Parse(raw)
	if err != nil || parameter.User != nil || parameter.Opaque != "" || parameter.Hostname() == "" || parameter.Fragment != "" {
		return false
	}
	host := parameter.Hostname()
	ip := net.ParseIP(host)
	return parameter.Scheme == "https" || parameter.Scheme == "http" && (strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback())
}

func (c Client) Authorize(params oauth.Authorization) (*url.URL, error) {
	if c.config.ClientID == "" || c.config.ClientSecret == "" || strings.TrimSpace(params.State) == "" ||
		!c.config.WithoutPKCE && strings.TrimSpace(params.Challenge) == "" {
		return nil, ErrConfiguration
	}
	if params.RedirectURI != "" && !ValidEndpoint(params.RedirectURI) {
		return nil, ErrConfiguration
	}
	address, err := url.Parse(c.config.AuthorizeURL)
	if err != nil {
		return nil, ErrConfiguration
	}
	query := address.Query()
	query.Set("client_id", c.config.ClientID)
	query.Set("response_type", "code")
	query.Set("scope", c.config.Scopes)
	query.Set("state", params.State)
	if c.config.WithoutPKCE {
		query.Del("code_challenge")
		query.Del("code_challenge_method")
	} else {
		query.Set("code_challenge", params.Challenge)
		query.Set("code_challenge_method", "S256")
	}
	if params.RedirectURI != "" {
		query.Set("redirect_uri", params.RedirectURI)
	}
	address.RawQuery = query.Encode()
	return address, nil
}

func (c Client) AccessToken(ctx context.Context, exchange oauth.Exchange) (string, error) {
	if c.config.ClientID == "" || c.config.ClientSecret == "" || c.config.Client == nil {
		return "", ErrConfiguration
	}
	if exchange.RedirectURI == "" {
		exchange.RedirectURI = c.config.DefaultRedirectURI
	}
	if exchange.Code == "" || len(exchange.Code) > 4096 ||
		!c.config.WithoutPKCE && (exchange.Verifier == "" || len(exchange.Verifier) > 128) ||
		exchange.RedirectURI != "" && !ValidEndpoint(exchange.RedirectURI) {
		return "", oauth.ErrRejected
	}
	body := url.Values{"client_id": {c.config.ClientID}, "client_secret": {c.config.ClientSecret}, "code": {exchange.Code}}
	if !c.config.ImplicitGrantType {
		body.Set("grant_type", "authorization_code")
	}
	if !c.config.WithoutPKCE {
		body.Set("code_verifier", exchange.Verifier)
	}
	if exchange.RedirectURI != "" {
		body.Set("redirect_uri", exchange.RedirectURI)
	}
	header := http.Header{"Accept": {"application/json"}, "Content-Type": {"application/x-www-form-urlencoded"}}
	if c.config.TokenBasicAuth {
		body.Del("client_secret")
		credentials := base64.StdEncoding.EncodeToString([]byte(c.config.ClientID + ":" + c.config.ClientSecret))
		header.Set("Authorization", "Basic "+credentials)
	}
	type tokenBody struct {
		AccessToken string          `json:"access_token"`
		Error       json.RawMessage `json:"error"`
	}
	response, err := c.config.Client.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: c.config.TokenURL, Header: header, Body: body.Encode()})
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if c.config.TokenError != nil {
		if tokenErr := c.config.TokenError(response.Status, response.Body); tokenErr != nil {
			return "", tokenErr
		}
	}
	if c.config.RejectGrant != nil && c.config.RejectGrant(response.Status, response.Body) {
		return "", oauth.ErrRejected
	}
	var data tokenBody
	if json.Unmarshal(response.Body, &data) != nil {
		if c.config.RejectGrant != nil && err == nil && response.Status >= 200 && response.Status < 300 {
			return "", errors.Join(ErrUpstream, errTokenResponse)
		}
		return "", ErrUpstream
	}
	var errorCode string
	if len(data.Error) > 0 && json.Unmarshal(data.Error, &errorCode) != nil {
		return "", ErrUpstream
	}
	if c.config.RejectGrant == nil && (response.Status == 200 || response.Status == 400) &&
		(errorCode == "invalid_grant" || errorCode == "bad_verification_code") {
		return "", oauth.ErrRejected
	}
	if err != nil || response.Status < 200 || response.Status >= 300 || errorCode != "" {
		return "", ErrUpstream
	}
	if data.AccessToken == "" {
		if c.config.RejectGrant != nil {
			return "", errors.Join(oauth.ErrRejected, errTokenResponse)
		}
		return "", oauth.ErrRejected
	}
	if len(data.AccessToken) > 8192 || strings.IndexFunc(data.AccessToken, func(c rune) bool { return c <= ' ' || c >= 127 }) >= 0 {
		if c.config.RejectGrant != nil {
			return "", errors.Join(ErrUpstream, errTokenResponse)
		}
		return "", ErrUpstream
	}
	return data.AccessToken, nil
}

func Profile[T any](ctx context.Context, client Client, endpoint, token string) (T, error) {
	if endpoint == "" {
		endpoint = client.config.ProfileURL
	}
	header := http.Header{"Authorization": {"Bearer " + token}, "Accept": {"application/json"}}
	value, response, err := httpclient.JSON[T](ctx, client.config.Client, httpclient.Request{Method: http.MethodGet, URL: endpoint, Header: header})
	if err != nil || response.Status < 200 || response.Status >= 300 {
		var zero T
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		return zero, ErrUpstream
	}
	return value, nil
}
