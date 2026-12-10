package generic

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/oauthclient"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestOAuthClientCodeRefreshRevocationAndResource(t *testing.T) {
	const clientID = "go-client"
	const clientSecret = "go-fixture-client-value"
	const initialToken = "go-fixture-access"
	const refreshToken = "go-fixture-refresh"
	now := time.Date(2026, time.December, 7, 22, 50, 0, 0, time.UTC)
	var revocations, redirections atomic.Int64
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirections.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer other.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			if r.Method != http.MethodPost || r.ParseForm() != nil || r.Form.Get("client_id") != clientID ||
				r.Form.Get("client_secret") != clientSecret || r.Header.Get("User-Agent") != "Go OAuth fixture" ||
				r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" || r.URL.Query().Get("tenant") != "go-tenant" {
				t.Error("token request lost configured credentials, headers or URL query")
			}
			switch r.Form.Get("grant_type") {
			case "authorization_code":
				if r.Form.Get("code") != "go-code" || r.Form.Get("code_verifier") != "go-verifier" ||
					r.Form.Get("redirect_uri") != "https://app.example.invalid/go-callback" || r.Form.Get("audience") != "go-api" {
					t.Error("authorization exchange lost code, PKCE or expected extension")
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token": initialToken, "refresh_token": refreshToken, "expires_in": 60, "scope": "read write",
				})
			case "refresh_token":
				if r.Form.Get("refresh_token") != refreshToken {
					t.Error("refresh exchange lost the existing refresh token")
				}
				w.Header().Set("Content-Type", "application/x-www-form-urlencoded")
				_, _ = w.Write([]byte("access_token=go-refreshed&token_type=Bearer&expires_in=30"))
			default:
				t.Error("unknown grant")
			}
		case "/api/record":
			var payload map[string]string
			if r.Method != http.MethodPatch || r.Header.Get("Authorization") != "Bearer "+initialToken ||
				r.Header.Get("X-Go-Request") != "go-api" || json.NewDecoder(r.Body).Decode(&payload) != nil || payload["value"] != "go-resource" {
				t.Error("resource request stripped auth or JSON record fields")
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_, _ = w.Write([]byte(`{"updated":true}`))
		case "/api/raw":
			_, _ = w.Write([]byte("go-plain-response"))
		case "/api/redirect":
			w.Header().Set("Location", other.URL)
			w.WriteHeader(http.StatusTemporaryRedirect)
		case "/revoke":
			revocations.Add(1)
			if r.Method != http.MethodPost || r.ParseForm() != nil || r.Form.Get("token") != initialToken ||
				r.Form.Get("client_secret") != clientSecret {
				t.Error("revoke did not send the credential and token form")
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Error("unexpected OAuth endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := New(Config{Clock: func() time.Time { return now }, UserAgent: "Go OAuth fixture", ResourceOrigins: []string{server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := oauthclient.GetProvider(registry); !errors.Is(err, oauthclient.ErrUnbonded) {
		t.Fatal("missing OAuth configuration chose a credential provider")
	}
	if err := oauthclient.SetProvider(registry, provider); err != nil || !oauthclient.HasProvider(registry) {
		t.Fatal("an explicit OAuth provider did not bond")
	}
	config := oauthclient.Config{ClientID: clientID, ClientSecret: clientSecret,
		AuthorizationURL: server.URL + "/authorize?prompt=consent", TokenURL: server.URL + "/token?tenant=go-tenant",
		RedirectURI: "https://app.example.invalid/go-callback", RevocationURL: server.URL + "/revoke",
		Scopes: []string{"read", "write"}, ScopeDelimiter: ","}
	auth, err := oauthclient.GetAuthorizationURL(registry, config, oauthclient.AuthorizationOptions{
		State: "go-state", CodeChallenge: "go-challenge", AdditionalParams: url.Values{"login_hint": {"go-user"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if q := auth.Query(); q.Get("prompt") != "consent" || q.Get("client_id") != clientID || q.Get("response_type") != "code" ||
		q.Get("scope") != "read,write" || q.Get("state") != "go-state" || q.Get("login_hint") != "go-user" ||
		q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") != "go-challenge" || q.Has("client_secret") {
		t.Fatal("authorization URL lost provider config, stable state, PKCE or secret isolation")
	}
	ctx := t.Context()
	result, err := oauthclient.GetToken(ctx, registry, config, "go-code", oauthclient.ExchangeOptions{
		CodeVerifier: "go-verifier", AdditionalParams: url.Values{"audience": {"go-api"}},
	})
	if err != nil || result.AccessToken != initialToken || result.RefreshToken != refreshToken || result.TokenType != "Bearer" ||
		result.Scope != "read write" || result.ExpiresIn == nil || *result.ExpiresIn != 60 || result.ExpiresAt != "2026-12-07T22:51:00.000Z" {
		t.Fatalf("JSON token response did not normalize token kind, expiry and scope: %v", err)
	}
	if output := fmt.Sprintf("%v %#v %v", result, result, config); strings.Contains(output, clientSecret) || strings.Contains(output, initialToken) {
		t.Fatal("diagnostic formatting exposed credentials")
	}
	refreshed, err := oauthclient.RefreshToken(ctx, registry, config, result.RefreshToken)
	if err != nil || refreshed.AccessToken != "go-refreshed" || refreshed.ExpiresAt != "2026-12-07T22:50:30.000Z" {
		t.Fatalf("form token response did not normalize expiry: %v", err)
	}
	body, err := oauthclient.Request(ctx, registry, result, server.URL+"/api/record", oauthclient.RequestOptions{
		Method: http.MethodPatch, Headers: http.Header{"X-Go-Request": {"go-api"}}, Body: map[string]string{"value": "go-resource"},
	})
	decoded, ok := body.(map[string]any)
	if err != nil || !ok || decoded["updated"] != true {
		t.Fatalf("resource JSON response was not returned: %v", err)
	}
	if plain, err := oauthclient.Request(ctx, registry, result, server.URL+"/api/raw", oauthclient.RequestOptions{}); err != nil || plain != "go-plain-response" {
		t.Fatal("resource text response was not preserved")
	}
	if _, err := oauthclient.Request(ctx, registry, result, other.URL, oauthclient.RequestOptions{}); !errors.Is(err, ErrResourceOrigin) {
		t.Fatal("OAuth bearer could be sent to an unapproved origin")
	}
	if _, err := oauthclient.Request(ctx, registry, result, server.URL+"/api/redirect", oauthclient.RequestOptions{}); !errors.Is(err, ErrUpstream) || redirections.Load() != 0 {
		t.Fatal("OAuth request followed a credentialed redirect")
	}
	if err := oauthclient.RevokeToken(ctx, registry, config, result.AccessToken); err != nil || revocations.Load() != 1 {
		t.Fatal("configured revoke failed")
	}
	t.Run("published provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_GENERIC_OAUTH_NODE_DIR")
		if fixture == "" {
			t.Skip("set MOLECULE_TEST_GENERIC_OAUTH_NODE_DIR to the pinned npm fixture")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "-e", publishedOAuthClientScript, server.URL)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var reference struct {
			AuthorizationURL   string
			Initial, Refreshed oauthclient.Tokens
			Updated            map[string]any
			Raw                string
		}
		if err != nil || json.Unmarshal(output, &reference) != nil {
			t.Fatal("published OAuth client contract did not complete")
		}
		address, err := url.Parse(reference.AuthorizationURL)
		if err != nil || address.Scheme != auth.Scheme || address.Host != auth.Host || address.Path != auth.Path ||
			!reflect.DeepEqual(address.Query(), auth.Query()) || !reflect.DeepEqual(reference.Initial, result) ||
			!reflect.DeepEqual(reference.Refreshed, refreshed) || !reflect.DeepEqual(reference.Updated, decoded) ||
			reference.Raw != "go-plain-response" || revocations.Load() != 2 || redirections.Load() != 0 {
			t.Fatal("published OAuth authorization, grant, request or revocation differed from Go")
		}
	})
}

const publishedOAuthClientScript = `
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-oauth-client-generic'
const [origin] = process.argv.slice(1)
Date.now = () => Date.parse('2026-12-07T22:50:00Z')
const provider = createProvider({ userAgent: 'Go OAuth fixture' })
const config = {
  clientId: 'go-client',
  clientSecret: 'go-fixture-client-value',
  authorizationUrl: origin + '/authorize?prompt=consent',
  tokenUrl: origin + '/token?tenant=go-tenant',
  revocationUrl: origin + '/revoke',
  redirectUri: 'https://app.example.invalid/go-callback',
  scopes: ['read', 'write'],
  scopeDelimiter: ',',
}
const AuthorizationURL = provider.getAuthorizationUrl(config, {
  state: 'go-state', codeChallenge: 'go-challenge', additionalParams: { login_hint: 'go-user' }
})
const Initial = await provider.getToken(config, 'go-code', { codeVerifier: 'go-verifier',
  additionalParams: { audience: 'go-api' } })
const Refreshed = await provider.refreshToken(config, Initial.refreshToken)
const Updated = await provider.request(Initial, origin + '/api/record', { method: 'PATCH',
  headers: { 'X-Go-Request': 'go-api' }, body: { value: 'go-resource' } })
const Raw = await provider.request(Initial, origin + '/api/raw')
await assert.rejects(provider.request(Initial, origin + '/api/redirect'), /307/)
await provider.revokeToken(config, Initial.accessToken)
process.stdout.write(JSON.stringify({ AuthorizationURL, Initial, Refreshed, Updated, Raw }))
`

func TestOAuthBasicClientAndSafeErrors(t *testing.T) {
	const clientSecret = "go-basic-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, secret, ok := r.BasicAuth()
		if !ok || user != "go-basic" || secret != clientSecret || r.ParseForm() != nil || r.Form.Has("client_secret") {
			t.Error("Basic auth method did not isolate the client secret from the form")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Form.Get("code") {
		case "go-missing":
			_, _ = w.Write([]byte(`{"unrelated":true}`))
		case "go-denied":
			_, _ = w.Write([]byte(`{"error":"access_denied","error_description":"go-upstream-sensitive-detail"}`))
		case "go-failure":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("go-upstream-sensitive-detail"))
		default:
			_, _ = w.Write([]byte(`{"access_token":"go-basic-result","expires_in":0}`))
		}
	}))
	defer server.Close()
	provider, err := New(Config{ClientAuthMethod: AuthHeader})
	if err != nil {
		t.Fatal(err)
	}
	config := oauthclient.Config{ClientID: "go-basic", ClientSecret: clientSecret, TokenURL: server.URL, RedirectURI: "myapp:/go-callback"}
	ctx := t.Context()
	for code, want := range map[string]error{"go-missing": ErrToken, "go-denied": ErrTokenRejected, "go-failure": ErrUpstream} {
		_, err := provider.GetToken(ctx, config, code, oauthclient.ExchangeOptions{})
		if !errors.Is(err, want) || strings.Contains(err.Error(), "go-upstream-sensitive-detail") {
			t.Fatal("OAuth failure lost classification or exposed an upstream response")
		}
	}
	if _, err := provider.GetToken(ctx, config, "go-code", oauthclient.ExchangeOptions{
		AdditionalParams: url.Values{"client_secret": {"go-injected"}},
	}); !errors.Is(err, ErrInput) {
		t.Fatal("extension parameters could override credentials")
	}
	if err := provider.RevokeToken(ctx, config, "go-unused"); !errors.Is(err, ErrNoRevocationURL) {
		t.Fatal("unsupported revocation did not return its own error")
	}
}
