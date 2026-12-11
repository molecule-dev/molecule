// Package generic implements a provider-neutral OAuth 2.0 client.
package generic

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/http/httpguts"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauthclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var (
	ErrInput           = errors.New("oauth-client: invalid OAuth configuration or input")
	ErrUpstream        = errors.New("oauth-client: upstream request failed")
	ErrToken           = errors.New("oauth-client: invalid token response")
	ErrTokenRejected   = errors.New("oauth-client: provider rejected the token request")
	ErrNoRevocationURL = errors.New("oauth-client: token revocation URL is not configured")
	ErrResourceOrigin  = errors.New("oauth-client: resource origin is not configured")
)

type AuthMethod string

const (
	AuthBody   AuthMethod = "body"
	AuthHeader AuthMethod = "header"
)

type Config struct {
	Timeout                  time.Duration
	UserAgent                string
	ClientAuthMethod         AuthMethod
	RevocationTokenParameter string
	ResourceOrigins          []string
	HTTP                     httpclient.Client
	Clock                    func() time.Time
}

type Provider struct {
	config  Config
	origins map[string]struct{}
}

var _ oauthclient.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Timeout == 0 {
		config.Timeout = 10 * time.Second
	}
	if config.UserAgent == "" {
		config.UserAgent = "molecule-oauth-client/1.0"
	}
	if config.ClientAuthMethod == "" {
		config.ClientAuthMethod = AuthBody
	}
	if config.RevocationTokenParameter == "" {
		config.RevocationTokenParameter = "token"
	}
	if config.Timeout < 0 || !httpguts.ValidHeaderFieldValue(config.UserAgent) ||
		(config.RevocationTokenParameter != "token" && config.RevocationTokenParameter != "access_token") ||
		(config.ClientAuthMethod != AuthBody && config.ClientAuthMethod != AuthHeader) {
		return nil, ErrInput
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	origins := make(map[string]struct{}, len(config.ResourceOrigins))
	for _, raw := range config.ResourceOrigins {
		origin, err := endpoint(raw)
		if err != nil || (origin.Path != "" && origin.Path != "/") || origin.RawQuery != "" || origin.ForceQuery {
			return nil, ErrInput
		}
		origins[originKey(origin)] = struct{}{}
	}
	return &Provider{config: config, origins: origins}, nil
}

func originKey(u *url.URL) string { return u.Scheme + "://" + strings.ToLower(u.Host) }

func endpoint(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Fragment != "" || u.Hostname() == "" {
		return nil, ErrInput
	}
	if u.Scheme == "https" {
		return u, nil
	}
	host := u.Hostname()
	ip := net.ParseIP(host)
	if u.Scheme == "http" && (strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback()) {
		return u, nil
	}
	return nil, ErrInput
}

func (p *Provider) send(ctx context.Context, address *url.URL, request httpclient.Request) (httpclient.Response, error) {
	client := p.config.HTTP
	if client == nil {
		var err error
		client, err = nethttp.New(nethttp.Config{
			BaseURL: originKey(address), Timeout: p.config.Timeout, RejectRedirects: true, MaxResponseBytes: 4 << 20,
		})
		if err != nil {
			return httpclient.Response{}, ErrInput
		}
	}
	if request.Header == nil {
		request.Header = make(http.Header)
	}
	request.Header.Set("User-Agent", p.config.UserAgent)
	request.URL = address.String()
	request.Timeout = p.config.Timeout
	reply, err := client.Do(ctx, request)
	if ctx.Err() != nil {
		return httpclient.Response{}, ctx.Err()
	}
	if err != nil || reply.Status < 200 || reply.Status >= 300 {
		return httpclient.Response{}, &vendorwire.Failure{Status: reply.Status, Cause: ErrUpstream}
	}
	return reply, nil
}

func (p *Provider) Request(ctx context.Context, tokens oauthclient.Tokens, rawURL string, options oauthclient.RequestOptions) (any, error) {
	address, err := endpoint(rawURL)
	if err != nil {
		return nil, err
	}
	if _, ok := p.origins[originKey(address)]; !ok {
		return nil, ErrResourceOrigin
	}
	if !validCredentials(tokens.AccessToken) || (tokens.TokenType != "" && !httpguts.ValidHeaderFieldName(tokens.TokenType)) {
		return nil, ErrToken
	}
	tokenType := tokens.TokenType
	if tokenType == "" {
		tokenType = "Bearer"
	}
	method := options.Method
	if method == "" {
		method = http.MethodGet
	}
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return nil, ErrInput
	}
	header := options.Headers.Clone()
	if header == nil {
		header = make(http.Header)
	}
	for key := range header {
		if strings.EqualFold(key, "Authorization") || strings.EqualFold(key, "Host") || strings.EqualFold(key, "Proxy-Authorization") {
			return nil, ErrInput
		}
	}
	header.Set("Authorization", tokenType+" "+tokens.AccessToken)
	body := options.Body
	if body != nil {
		contentType := options.ContentType
		if contentType == "" {
			contentType = "application/json"
		}
		header.Set("Content-Type", contentType)
	}
	reply, err := p.send(ctx, address, httpclient.Request{Method: method, Header: header, Body: body})
	if err != nil {
		return nil, err
	}
	if strings.Contains(strings.ToLower(reply.Header.Get("Content-Type")), "application/json") {
		var payload any
		if json.Unmarshal(reply.Body, &payload) != nil {
			return nil, ErrUpstream
		}
		return payload, nil
	}
	return string(reply.Body), nil
}
