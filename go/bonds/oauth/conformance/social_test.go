package conformance_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/oauth/discord"
	"github.com/molecule-dev/molecule/go/bonds/oauth/facebook"
	"github.com/molecule-dev/molecule/go/bonds/oauth/linkedin"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

func TestDiscordFacebookAndLinkedInOAuth(t *testing.T) {
	const id, credential = "go-oauth-app", "go-oauth-synthetic-credential"
	const redirect = "https://go.example.test/go-callback"
	const acceptedToken = "go-oauth-exchanged-token"
	type entry struct {
		name, scope, profile, alternate, rejectedBody string
		pkce, grantType                               bool
		want, wantAlternate                           oauth.User
		new                                           func(oauthwire.ApplicationConfig) (*oauthwire.Application, error)
	}
	variants := []entry{
		{name: "discord", scope: "identify email", pkce: true, grantType: true, new: discord.New,
			profile:      `{"id":"go-d/?","username":"go-handle","global_name":"Go Discord","avatar":"go-a/?","email":"go-discord@example.test","verified":true}`,
			alternate:    `{"id":"go-discord","email":"go-discord@example.test","verified":"true"}`,
			rejectedBody: `{"error":"invalid_grant"}`,
			want: oauth.User{Subject: "go-d/?", Username: "go-handle@discord", Name: "Go Discord", Avatar: "https://cdn.discordapp.com/avatars/go-d%2F%3F/go-a%2F%3F.png",
				Email: "go-discord@example.test", EmailVerified: true},
			wantAlternate: oauth.User{Subject: "go-discord", Username: "go-discord@discord", Email: "go-discord@example.test"}},
		{name: "facebook", scope: "email,public_profile", new: facebook.New,
			profile:      `{"id":"go-facebook","name":"Go Facebook","email":"go-facebook@example.test","email_verified":true,"picture":{"data":{"url":"https://go.example.test/go-face"}}}`,
			alternate:    `{"id":"go-facebook","picture":{"data":{"is_silhouette":true,"url":"https://go.example.test/go-placeholder"}}}`,
			rejectedBody: `{"error":{"type":"OAuthException","code":100,"error_subcode":36009,"message":"go-vendor-diagnostic"}}`,
			want: oauth.User{Subject: "go-facebook", Username: "go-facebook@example.test@facebook", Name: "Go Facebook", Avatar: "https://go.example.test/go-face",
				Email: "go-facebook@example.test"},
			wantAlternate: oauth.User{Subject: "go-facebook", Username: "go-facebook@facebook"}},
		{name: "linkedin", scope: "openid profile email", grantType: true, new: linkedin.New,
			profile:      `{"sub":"go-linkedin","given_name":"Go","family_name":"LinkedIn","email":"go-linkedin@example.test","email_verified":true,"picture":"https://go.example.test/go-portrait"}`,
			alternate:    `{"sub":"go-linkedin","email_verified":true,"given_name":42,"name":"Go LinkedIn"}`,
			rejectedBody: `{"error":"invalid_grant"}`,
			want: oauth.User{Subject: "go-linkedin", Username: "go-linkedin@example.test@linkedin", Name: "Go LinkedIn", Avatar: "https://go.example.test/go-portrait",
				Email: "go-linkedin@example.test", EmailVerified: true},
			wantAlternate: oauth.User{Subject: "go-linkedin", Username: "go-linkedin@linkedin", Name: "Go LinkedIn"}},
	}
	for _, provider := range variants {
		t.Run(provider.name, func(t *testing.T) {
			prefix := "OAUTH_" + strings.ToUpper(provider.name) + "_"
			t.Setenv(prefix+"CLIENT_ID", id)
			t.Setenv(prefix+"CLIENT_SECRET", credential)
			t.Setenv("APP_ORIGIN", redirect)

			var profileCalls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method + " " + r.URL.Path {
				case "POST /go-token":
					if r.ParseForm() != nil || r.Form.Get("client_id") != id || r.Form.Get("client_secret") != credential || r.Form.Get("redirect_uri") != redirect ||
						r.Form.Has("grant_type") != provider.grantType || provider.grantType && r.Form.Get("grant_type") != "authorization_code" ||
						r.Form.Has("code_verifier") != provider.pkce || provider.pkce && r.Form.Get("code_verifier") != "go-verifier" {
						t.Error("code exchange lost the provider's expected form fields")
					}
					switch r.Form.Get("code") {
					case "go-denied":
						w.WriteHeader(http.StatusBadRequest)
						_, _ = fmt.Fprint(w, provider.rejectedBody)
					case "go-bad-client":
						w.WriteHeader(http.StatusBadRequest)
						_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_client", "description": credential})
					case "go-redirect":
						http.Redirect(w, r, "/go-unexpected", http.StatusTemporaryRedirect)
					case "go-header-value":
						_, _ = fmt.Fprint(w, `{"access_token":"go-auth-token\r\n"}`)
					case "go-no-token":
						_, _ = fmt.Fprint(w, `{"token_type":"Bearer"}`)
					default:
						_ = json.NewEncoder(w).Encode(map[string]string{"access_token": acceptedToken})
					}
				case "GET /go-profile":
					if r.Header.Get("Authorization") != "Bearer "+acceptedToken || r.URL.Query().Get("fixture") != "go-profile-query" {
						t.Error("profile request lost the exchanged token or configured query")
					}
					switch profileCalls.Add(1) {
					case 1:
						_, _ = fmt.Fprint(w, provider.profile)
					case 2:
						_, _ = fmt.Fprint(w, provider.alternate)
					default:
						_, _ = fmt.Fprint(w, `{"id":37,"sub":37}`)
					}
				default:
					t.Error("OAuth client reached an unexpected location")
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			t.Setenv(prefix+"AUTHORIZE_URL", "")
			t.Setenv(prefix+"TOKEN_URL", "")
			t.Setenv(prefix+"USER_URL", "")
			cfg := oauthwire.ApplicationConfig{AuthorizeURL: server.URL + "/go-authorize?code_challenge=go-fixed", TokenURL: server.URL + "/go-token",
				ProfileURL: server.URL + "/go-profile?fixture=go-profile-query"}
			withoutExplicitCredentials, err := provider.new(cfg)
			if err != nil {
				t.Fatal("could not configure the isolated OAuth endpoints")
			}
			var setup *secrets.ConfigError
			if _, err := withoutExplicitCredentials.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge"}); !errors.As(err, &setup) ||
				setup.ErrorKey() != "config.notConfigured" || !strings.Contains(setup.Error(), prefix+"CLIENT_ID") {
				t.Fatal("a different endpoint inherited the deployment credential or lost configuration guidance")
			}
			cfg.ClientID, cfg.ClientSecret = id, credential
			app, err := provider.new(cfg)
			if err != nil {
				t.Fatal("could not initialize the OAuth wire fixture")
			}
			authorize, err := app.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge", RedirectURI: redirect})
			if err != nil {
				t.Fatal("could not build the browser authorization URL")
			}
			query := authorize.Query()
			if query.Get("state") != "go-state" || query.Get("redirect_uri") != redirect || query.Get("client_id") != id || query.Get("scope") != provider.scope ||
				query.Get("response_type") != "code" || strings.Contains(authorize.String(), credential) || query.Has("code_challenge") != provider.pkce ||
				provider.pkce && (query.Get("code_challenge") != "go-challenge" || query.Get("code_challenge_method") != "S256") {
				t.Fatal("browser authorization URL lost the exact scope, state, redirect or PKCE policy")
			}
			if _, err := app.Authorize(oauth.Authorization{Challenge: "go-challenge"}); err == nil {
				t.Fatal("an authorization URL was issued without state")
			}
			exchange := oauth.Exchange{Code: "go-approved", Verifier: "go-verifier"}
			for _, want := range []oauth.User{provider.want, provider.wantAlternate} {
				user, err := app.Verify(t.Context(), exchange)
				private := user.ProfileData
				user.ProfileData = oauth.ProfileData{}
				if err != nil || user != want || private.JSON() == "" {
					t.Fatal("provider profile lost its identity, private data, optional fields or verified mailbox policy")
				}
			}
			if _, err := app.Verify(t.Context(), exchange); !errors.Is(err, oauthwire.ErrUpstream) || profileCalls.Load() != 3 {
				t.Fatal("a provider profile with a non-string identity was accepted")
			}
			exchange.Code = "go-denied"
			if _, err := app.Verify(t.Context(), exchange); !errors.Is(err, oauth.ErrRejected) {
				t.Fatal("an affirmatively rejected authorization code lost its classification")
			}
			exchange.Code = "go-no-token"
			if _, err := app.Verify(t.Context(), exchange); !errors.Is(err, oauth.ErrRejected) || profileCalls.Load() != 3 {
				t.Fatal("a successful token response without credentials attempted to load a profile")
			}
			for _, code := range []string{"go-bad-client", "go-redirect", "go-header-value"} {
				exchange.Code = code
				if _, err := app.Verify(t.Context(), exchange); !errors.Is(err, oauthwire.ErrUpstream) || strings.Contains(err.Error(), credential) || profileCalls.Load() != 3 {
					t.Fatal("an upstream failure, redirect or unsafe token escaped the credential boundary")
				}
			}
			serialized, err := json.Marshal(cfg)
			if err != nil || strings.Contains(string(serialized), credential) || strings.Contains(fmt.Sprintf("%#v %#v", cfg, app), credential) {
				t.Fatal("OAuth configuration exposed the confidential client credential")
			}
		})
	}
}

func TestSocialOAuthUsesLateDeploymentConfiguration(t *testing.T) {
	const clientID = "go-late-social-app"
	const credential = "go-late-synthetic-social-credential"
	type binding struct {
		name, host, path string
		new              func(oauthwire.ApplicationConfig) (*oauthwire.Application, error)
	}
	for _, provider := range []binding{
		{"discord", "discord.com", "/oauth2/authorize", discord.New},
		{"facebook", "www.facebook.com", "/dialog/oauth", facebook.New},
		{"linkedin", "www.linkedin.com", "/oauth/v2/authorization", linkedin.New},
	} {
		t.Run(provider.name, func(t *testing.T) {
			prefix := "OAUTH_" + strings.ToUpper(provider.name) + "_"
			for _, key := range []string{"CLIENT_ID", "CLIENT_SECRET", "AUTHORIZE_URL", "TOKEN_URL", "USER_URL"} {
				t.Setenv(prefix+key, "")
			}
			app, err := provider.new(oauthwire.ApplicationConfig{})
			if err != nil {
				t.Fatal("construction required bindings before late secret resolution")
			}
			params := oauth.Authorization{State: "go-late-state", Challenge: "go-late-challenge"}
			var missing *secrets.ConfigError
			if _, err := app.Authorize(params); !errors.As(err, &missing) || !strings.Contains(missing.Error(), prefix+"CLIENT_ID") {
				t.Fatal("the missing client ID had no setup diagnostic")
			}
			t.Setenv(prefix+"CLIENT_ID", clientID)
			t.Setenv(prefix+"CLIENT_SECRET", credential)
			address, err := app.Authorize(params)
			if err != nil || address.Scheme != "https" || address.Host != provider.host || address.Path != provider.path ||
				address.Query().Get("client_id") != clientID || strings.Contains(address.String(), credential) {
				t.Fatal("late credentials did not produce the canonical provider authorize URL")
			}
			t.Setenv(prefix+"AUTHORIZE_URL", "http://example.invalid/go-insecure")
			if _, err := app.Authorize(params); err == nil || strings.Contains(err.Error(), credential) {
				t.Fatal("a late insecure endpoint override bypassed validation")
			}
		})
	}
}
