// Package wearablewire shares the per-account OAuth lifecycle across wearable providers.
package wearablewire

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"hash/maphash"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/oauthclient/generic"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauthclient"
	"github.com/molecule-dev/molecule/go/core/wearable"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIBaseURL       string
	AuthorizationURL string
	TokenURL         string
	RevocationURL    string
	ClientID         string
	ClientSecret     string
	RedirectURI      string
	Scopes           []string
	Store            wearable.CredentialsStore
	HTTP             httpclient.Client
	Clock            func() time.Time
	Timeout          time.Duration
}

func (Config) String() string   { return "wearable OAuth configuration" }
func (Config) GoString() string { return "wearable OAuth configuration" }

type Defaults struct {
	Name, Environment            string
	APIBaseURL, AuthorizationURL string
	TokenURL, RevocationURL      string
	RevocationTokenParameter     string
	Scopes                       []string
	RequireClientSecret          bool
	Metric                       bool
}

type Client struct {
	name   string
	config oauthclient.Config
	oauth  oauthclient.Provider
	api    vendorwire.Transport
	store  wearable.CredentialsStore
	clock  func() time.Time
	metric bool
	seed   maphash.Seed
	gate   [64]chan struct{}
}

func New(config Config, defaults Defaults) (*Client, error) {
	if config.Store == nil || config.RedirectURI == "" {
		return nil, errors.New("wearable: an encrypted credentials store and redirect URI are required")
	}
	if config.ClientID == "" {
		config.ClientID = os.Getenv(defaults.Environment + "_CLIENT_ID")
	}
	if config.ClientSecret == "" {
		config.ClientSecret = os.Getenv(defaults.Environment + "_CLIENT_SECRET")
	}
	if config.ClientID == "" || defaults.RequireClientSecret && config.ClientSecret == "" {
		return nil, errors.New("wearable: OAuth client credentials are not configured")
	}
	for value, fallback := range map[*string]string{&config.APIBaseURL: defaults.APIBaseURL, &config.AuthorizationURL: defaults.AuthorizationURL,
		&config.TokenURL: defaults.TokenURL, &config.RevocationURL: defaults.RevocationURL} {
		if *value == "" {
			*value = fallback
		}
	}
	if config.Scopes == nil {
		config.Scopes = defaults.Scopes
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.HTTP == nil {
		var err error
		config.HTTP, err = nethttp.New(nethttp.Config{Timeout: config.Timeout, RejectRedirects: true, MaxResponseBytes: 4 << 20})
		if err != nil {
			return nil, wearable.ErrAuthorization
		}
	}
	api, err := vendorwire.New(config.APIBaseURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, err
	}
	for _, endpoint := range []string{config.TokenURL, config.RevocationURL} {
		if _, err := vendorwire.NewEndpoint(endpoint, config.Timeout, config.HTTP); err != nil {
			return nil, err
		}
	}
	auth := generic.AuthBody
	if config.ClientSecret != "" {
		auth = generic.AuthHeader
	}
	oauth, err := generic.New(generic.Config{ClientAuthMethod: auth, RevocationTokenParameter: defaults.RevocationTokenParameter,
		Timeout: config.Timeout, HTTP: config.HTTP, Clock: config.Clock})
	if err != nil {
		return nil, err
	}
	provider := &Client{name: defaults.Name, oauth: oauth, api: api, store: config.Store, clock: config.Clock, metric: defaults.Metric,
		seed: maphash.MakeSeed(), config: oauthclient.Config{ID: defaults.Name, ClientID: config.ClientID, ClientSecret: config.ClientSecret,
			AuthorizationURL: config.AuthorizationURL, TokenURL: config.TokenURL, RevocationURL: config.RevocationURL,
			RedirectURI: config.RedirectURI, Scopes: slices.Clone(config.Scopes)}}
	if _, err := oauth.GetAuthorizationURL(provider.config, oauthclient.AuthorizationOptions{}); err != nil {
		return nil, err
	}
	for i := range provider.gate {
		provider.gate[i] = make(chan struct{}, 1)
	}
	return provider, nil
}

func (*Client) String() string   { return "wearable OAuth client" }
func (*Client) GoString() string { return "wearable OAuth client" }

type Authorization struct {
	URL   string `json:"url"`
	State string `json:"state"`
}

func (p *Client) StartAuthorize(pkce bool) (Authorization, string, error) {
	options := oauthclient.AuthorizationOptions{State: rand.Text()}
	verifier := ""
	if pkce {
		var seed [32]byte
		if _, err := rand.Read(seed[:]); err != nil {
			return Authorization{}, "", wearable.ErrAuthorization
		}
		verifier = base64.RawURLEncoding.EncodeToString(seed[:])
		fingerprint := sha256.Sum256([]byte(verifier))
		options.CodeChallenge = base64.RawURLEncoding.EncodeToString(fingerprint[:])
	}
	url, err := p.oauth.GetAuthorizationURL(p.config, options)
	if err != nil {
		return Authorization{}, "", err
	}
	return Authorization{URL: url.String(), State: options.State}, verifier, nil
}

func (p *Client) acquire(ctx context.Context, userID string) (func(), error) {
	if userID == "" || len(userID) > 4096 || strings.ContainsAny(userID, "\x00\r\n") {
		return nil, wearable.ErrNotConnected
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	lock := p.gate[maphash.String(p.seed, userID)%uint64(len(p.gate))]
	select {
	case lock <- struct{}{}:
		return func() { <-lock }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (p *Client) Name() string { return p.name }

func (p *Client) Connect(ctx context.Context, userID, code, verifier string) (wearable.Connection, error) {
	release, err := p.acquire(ctx, userID)
	if err != nil {
		return wearable.Connection{}, err
	}
	defer release()
	tokens, err := p.oauth.GetToken(ctx, p.config, code, oauthclient.ExchangeOptions{CodeVerifier: verifier})
	if err != nil {
		return wearable.Connection{}, err
	}
	connection := wearable.Connection{UserID: userID, ProviderAccountID: tokens.ProviderAccountID, ConnectedAt: p.clock().UnixMilli()}
	return p.commit(ctx, connection, tokens)
}

func (p *Client) read(ctx context.Context, userID string) (wearable.Connection, error) {
	connection, err := p.store.Read(ctx, userID, p.name)
	if err != nil {
		if ctx.Err() != nil {
			return wearable.Connection{}, ctx.Err()
		}
		return wearable.Connection{}, wearable.ErrCredentials
	}
	if connection == nil || connection.UserID != userID {
		return wearable.Connection{}, wearable.ErrNotConnected
	}
	return *connection, nil
}

func (p *Client) commit(ctx context.Context, connection wearable.Connection, tokens oauthclient.Tokens) (wearable.Connection, error) {
	if tokens.RefreshToken == "" {
		return wearable.Connection{}, wearable.ErrAuthorization
	}
	connection.AccessToken = tokens.AccessToken
	connection.RefreshToken = tokens.RefreshToken
	connection.ExpiresAt = nil
	if expiry, err := time.Parse(time.RFC3339Nano, tokens.ExpiresAt); err == nil {
		ms := expiry.UnixMilli()
		connection.ExpiresAt = &ms
	}
	if tokens.Scope != "" {
		connection.Scopes = strings.Fields(tokens.Scope)
	}
	if err := p.store.Write(ctx, p.name, connection); err != nil {
		if ctx.Err() != nil {
			return wearable.Connection{}, ctx.Err()
		}
		return wearable.Connection{}, wearable.ErrCredentials
	}
	return connection, nil
}

func (p *Client) refresh(ctx context.Context, connection wearable.Connection) (wearable.Connection, error) {
	if connection.RefreshToken == "" {
		return wearable.Connection{}, wearable.ErrAuthorization
	}
	tokens, err := p.oauth.RefreshToken(ctx, p.config, connection.RefreshToken)
	if err != nil {
		return wearable.Connection{}, err
	}
	return p.commit(ctx, connection, tokens)
}

func (p *Client) RefreshConnection(ctx context.Context, userID string) (wearable.Connection, error) {
	release, err := p.acquire(ctx, userID)
	if err != nil {
		return wearable.Connection{}, err
	}
	defer release()
	connection, err := p.read(ctx, userID)
	if err != nil {
		return wearable.Connection{}, err
	}
	return p.refresh(ctx, connection)
}

func (p *Client) Disconnect(ctx context.Context, userID string) error {
	release, err := p.acquire(ctx, userID)
	if err != nil {
		return err
	}
	defer release()
	connection, _ := p.read(ctx, userID)
	if err := p.store.Remove(ctx, userID, p.name); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return wearable.ErrCredentials
	}
	if connection.AccessToken != "" {
		_ = p.oauth.RevokeToken(ctx, p.config, connection.AccessToken)
	}
	return nil
}

func (p *Client) usable(ctx context.Context, userID, rejectedToken string) (wearable.Connection, bool, error) {
	release, err := p.acquire(ctx, userID)
	if err != nil {
		return wearable.Connection{}, false, err
	}
	defer release()
	connection, err := p.read(ctx, userID)
	if err != nil {
		return wearable.Connection{}, false, err
	}
	if connection.ExpiresAt != nil && *connection.ExpiresAt <= p.clock().UnixMilli() ||
		connection.AccessToken == "" || rejectedToken != "" && rejectedToken == connection.AccessToken {
		connection, err = p.refresh(ctx, connection)
		return connection, true, err
	}
	return connection, false, nil
}

func Get[T any](ctx context.Context, p *Client, userID, path string, query url.Values) (T, error) {
	var data T
	connection, refreshed, err := p.usable(ctx, userID, "")
	if err != nil {
		return data, err
	}
	request := func(connection wearable.Connection) (httpclient.Response, error) {
		if len(connection.AccessToken) > 16384 || strings.ContainsAny(connection.AccessToken, " \t\r\n\x00") {
			return httpclient.Response{}, wearable.ErrAuthorization
		}
		header := http.Header{"Authorization": {"Bearer " + connection.AccessToken}, "Accept": {"application/json"}}
		if p.metric {
			header.Set("Accept-Language", "metric")
		}
		return p.api.Do(ctx, httpclient.Request{Method: http.MethodGet, URL: path, Header: header, Query: query})
	}
	response, err := request(connection)
	if err != nil && response.Status == http.StatusUnauthorized && !refreshed {
		newConnection, _, err := p.usable(ctx, userID, connection.AccessToken)
		if err != nil {
			return data, err
		}
		response, err = request(newConnection)
		if err != nil {
			return data, err
		}
	} else if err != nil {
		return data, err
	}
	if err := json.Unmarshal(response.Body, &data); err != nil {
		return data, errors.New("wearable: invalid provider response")
	}
	return data, nil
}
