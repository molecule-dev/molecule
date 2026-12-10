package oauthwire

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// ApplicationConfig supplies the settings for a confidential OAuth application.
type ApplicationConfig struct {
	ClientID, RedirectURI              string
	ClientSecret                       string `json:"-"`
	AuthorizeURL, TokenURL, ProfileURL string
	Client                             httpclient.Client `json:"-"`
	Registry                           *bond.Registry    `json:"-"`
}

func (ApplicationConfig) String() string     { return "OAuth application configuration" }
func (c ApplicationConfig) GoString() string { return c.String() }

// ApplicationSpec defines the provider's wire protocol and verified profile mapping.
type ApplicationSpec struct {
	Name, Label, AuthorizeURL, TokenURL, ProfileURL, Scopes string
	WithoutPKCE, ImplicitGrantType, TokenBasicAuth          bool
	ProfileEnvelope                                         string
	ProfileParameters                                       map[string]string
	Definitions                                             []secrets.Definition
	Normalize                                               func(Fields) oauth.User
	RejectGrant                                             func(int, []byte) bool
	TokenError                                              func(int, []byte) error
}

type Application struct {
	config ApplicationConfig
	spec   ApplicationSpec
}

func NewApplication(cfg ApplicationConfig, spec ApplicationSpec) (*Application, error) {
	app := &Application{config: cfg, spec: spec}
	if _, _, err := app.connect(); err != nil {
		return nil, err
	}
	return app, nil
}

func (p *Application) connect() (Client, string, error) {
	cfg, spec := p.config, p.spec
	prefix := "OAUTH_" + strings.ToUpper(spec.Name) + "_"
	clientIDKey := prefix + "CLIENT_ID"
	clientSecretKey := prefix + "CLIENT_SECRET"
	deploymentAuthorize := EnvOr("", prefix+"AUTHORIZE_URL", spec.AuthorizeURL)
	deploymentToken := EnvOr("", prefix+"TOKEN_URL", spec.TokenURL)
	deploymentProfile := EnvOr("", prefix+"USER_URL", spec.ProfileURL)
	rejectGrant := spec.RejectGrant
	if rejectGrant == nil {
		rejectGrant = InvalidGrant
	}
	settings := Config{
		ClientID: cfg.ClientID, ClientSecret: cfg.ClientSecret, Client: cfg.Client,
		AuthorizeURL: cmp.Or(cfg.AuthorizeURL, deploymentAuthorize), TokenURL: cmp.Or(cfg.TokenURL, deploymentToken),
		ProfileURL: cmp.Or(cfg.ProfileURL, deploymentProfile), Scopes: spec.Scopes,
		DefaultRedirectURI: EnvOr(cfg.RedirectURI, "APP_ORIGIN", ""), WithoutPKCE: spec.WithoutPKCE,
		ImplicitGrantType: spec.ImplicitGrantType, TokenBasicAuth: spec.TokenBasicAuth,
		RejectGrant: rejectGrant, TokenError: spec.TokenError, Timeout: 15 * time.Second,
	}
	if cfg.Client == nil && settings.AuthorizeURL == deploymentAuthorize && settings.TokenURL == deploymentToken && settings.ProfileURL == deploymentProfile {
		settings.ClientID = EnvOr(cfg.ClientID, clientIDKey, "")
		settings.ClientSecret = EnvOr(cfg.ClientSecret, clientSecretKey, "")
	}
	var missingKey string
	if settings.ClientID == "" {
		missingKey = clientIDKey
	} else if settings.ClientSecret == "" {
		missingKey = clientSecretKey
	}
	if len(spec.ProfileParameters) > 0 {
		profile, err := url.Parse(settings.ProfileURL)
		if err != nil {
			return Client{}, missingKey, ErrConfiguration
		}
		query := profile.Query()
		for key, value := range spec.ProfileParameters {
			if !query.Has(key) {
				query.Set(key, value)
			}
		}
		profile.RawQuery = query.Encode()
		settings.ProfileURL = profile.String()
	}
	wire, err := New(settings)
	return wire, missingKey, err
}

func (p *Application) String() string   { return p.spec.Label + " OAuth provider" }
func (p *Application) GoString() string { return p.String() }

func (p *Application) Authorize(params oauth.Authorization) (*url.URL, error) {
	wire, missingKey, err := p.connect()
	if err != nil {
		return nil, err
	}
	if missingKey != "" {
		return nil, NotConfigured(missingKey, p.spec.Label+" OAuth", p.spec.Definitions)
	}
	return wire.Authorize(params)
}

func (p *Application) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	const exchangeOperation = "exchangeCodeForTokens"
	const profileOperation = "getUserInfo"
	wire, missingKey, err := p.connect()
	if err != nil {
		p.track(ctx, exchangeOperation, "OAuthConfigurationError")
		return oauth.User{}, err
	}
	if missingKey != "" {
		p.track(ctx, exchangeOperation, "OAuthConfigurationError")
		return oauth.User{}, NotConfigured(missingKey, p.spec.Label+" OAuth", p.spec.Definitions)
	}
	token, err := wire.AccessToken(ctx, exchange)
	if err != nil {
		name := "OAuthTransportError"
		if errors.Is(err, ErrConfiguration) {
			name = "OAuthConfigurationError"
		} else if errors.Is(err, errTokenResponse) {
			name = "OAuthResponseError"
		} else if errors.Is(err, oauth.ErrRejected) {
			name = "OAuthGrantRejected"
		}
		p.track(ctx, exchangeOperation, name)
		return oauth.User{}, err
	}
	raw, err := Profile[json.RawMessage](ctx, wire, "", token)
	if err != nil {
		p.track(ctx, profileOperation, "OAuthTransportError")
		return oauth.User{}, err
	}
	if p.spec.ProfileEnvelope != "" {
		var members map[string]json.RawMessage
		if json.Unmarshal(raw, &members) == nil {
			raw = members[p.spec.ProfileEnvelope]
		} else {
			raw = nil
		}
	}
	var fields Fields
	if json.Unmarshal(raw, &fields) != nil {
		p.track(ctx, profileOperation, "OAuthResponseError")
		return oauth.User{}, ErrUpstream
	}
	user := p.spec.Normalize(fields)
	if strings.TrimSpace(user.Subject) == "" {
		p.track(ctx, profileOperation, "OAuthResponseError")
		return oauth.User{}, ErrUpstream
	}
	user.ProfileData = oauth.NewProfileData(raw)
	return user, nil
}

func (p *Application) track(ctx context.Context, operation, classification string) {
	analytics.TrackBondFailure(ctx, p.config.Registry, analytics.BondFailure{
		Bond: "oauth-" + p.spec.Name, Operation: operation, ErrorName: classification,
	})
}

// InvalidGrant checks the standard affirmative rejection of an authorization code.
func InvalidGrant(status int, body []byte) bool {
	if status != http.StatusBadRequest && status != http.StatusOK {
		return false
	}
	var response struct {
		Error string `json:"error"`
	}
	return json.Unmarshal(body, &response) == nil && response.Error == "invalid_grant"
}

// Fields is an untrusted provider profile. Only explicitly typed claims are used.
type Fields map[string]any

func (f Fields) Text(key string) string {
	value, _ := f[key].(string)
	return value
}

func (f Fields) True(key string) bool {
	value, _ := f[key].(bool)
	return value
}

func (f Fields) Object(key string) Fields {
	value, _ := f[key].(map[string]any)
	return value
}
