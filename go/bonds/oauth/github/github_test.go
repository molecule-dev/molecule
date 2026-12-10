package github_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/oauth/github"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestGitHubAmbientCredentialsStayWithConfiguredEndpoints(t *testing.T) {
	const clientID, clientSecret = "go-ambient-application", "go-ambient-fixture-secret"
	t.Setenv("OAUTH_GITHUB_CLIENT_ID", clientID)
	t.Setenv("OAUTH_GITHUB_CLIENT_SECRET", clientSecret)
	for _, name := range []string{"AUTHORIZE_URL", "TOKEN_URL", "USER_URL", "EMAILS_URL"} {
		t.Setenv("OAUTH_GITHUB_"+name, "")
	}
	var exchanged atomic.Bool
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/go-token" || r.ParseForm() != nil ||
			r.Form.Get("client_id") != clientID || r.Form.Get("client_secret") != clientSecret {
			t.Error("deployment credential exchange reached the wrong endpoint or lost its configured credentials")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		exchanged.Store(true)
		_, _ = fmt.Fprint(w, `{"error":"bad_verification_code"}`)
	}))
	defer fixture.Close()
	client, err := nethttp.New(nethttp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, config := range []github.Config{
		{AuthorizeURL: fixture.URL + "/go-authorize"},
		{ClientID: clientID, TokenURL: fixture.URL + "/go-token"},
		{ProfileURL: fixture.URL + "/go-profile"},
		{EmailURL: fixture.URL + "/go-emails"},
		{Client: client},
	} {
		provider, err := github.New(config)
		if err != nil {
			t.Fatal("valid explicit GitHub endpoint could not be configured without credentials")
		}
		var configuration *secrets.ConfigError
		if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-code", Verifier: "go-verifier"}); !errors.As(err, &configuration) {
			t.Fatal("endpoint or transport override inherited deployment credentials")
		}
	}
	if exchanged.Load() {
		t.Fatal("an endpoint override received the ambient token exchange")
	}
	t.Setenv("OAUTH_GITHUB_AUTHORIZE_URL", fixture.URL+"/go-authorize")
	t.Setenv("OAUTH_GITHUB_TOKEN_URL", fixture.URL+"/go-token")
	t.Setenv("OAUTH_GITHUB_USER_URL", fixture.URL+"/go-profile")
	t.Setenv("OAUTH_GITHUB_EMAILS_URL", fixture.URL+"/go-emails")
	provider, err := github.New(github.Config{})
	if err != nil {
		t.Fatal("could not configure the deployment's own GitHub endpoints")
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-code", Verifier: "go-verifier"}); !errors.Is(err, oauth.ErrRejected) || !exchanged.Load() {
		t.Fatal("the deployment's configured OAuth endpoints did not use its credentials")
	}
}

func TestGitHubCallbackAndMailboxDiscovery(t *testing.T) {
	const credential = "go-synthetic-github-secret"
	const origin = "https://example.test/go-app"
	t.Setenv("APP_ORIGIN", origin)
	t.Setenv("OAUTH_GITHUB_CLIENT_ID", "")
	t.Setenv("OAUTH_GITHUB_CLIENT_SECRET", "")
	t.Setenv("OAUTH_GITHUB_EMAILS_URL", "https://example.test/go-deployment-emails")
	registry := new(bond.Registry)
	telemetry := make(githubTelemetry, 3)
	if err := analytics.SetProvider(registry, telemetry); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /go-token":
			if r.ParseForm() != nil || r.Form.Get("redirect_uri") != origin || r.Form.Get("client_secret") != credential || r.Form.Get("code_verifier") != "go-verifier" {
				t.Error("authorized exchange lost its configured callback or verifier")
			}
			if r.Form.Get("code") == "go-rejected" {
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "bad_verification_code"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": r.Form.Get("code")})
		case "GET /go-user":
			switch r.Header.Get("Authorization") {
			case "Bearer go-private":
				_, _ = fmt.Fprint(w, `{"id":"go-person","login":"go-account"}`)
			case "Bearer go-legacy":
				_, _ = fmt.Fprint(w, `{"id":37.0,"login":"go-account","email":"go-public@example.test"}`)
			case "Bearer go-subject-fallback":
				_, _ = fmt.Fprint(w, `{"id":42,"login":false,"name":{"unused":true},"bio":"Go bio","avatar_url":null,"email":31}`)
			case "Bearer go-broken-profile":
				_, _ = fmt.Fprint(w, `{"id":false,"login":"go-account"}`)
			default:
				t.Error("GitHub profile did not receive its access token")
				w.WriteHeader(http.StatusUnauthorized)
			}
		case "GET /go-user/emails":
			if r.URL.Query().Get("view") != "go-private" {
				t.Error("GitHub email path construction lost its query parameter")
			}
			if r.Header.Get("Authorization") == "Bearer go-legacy" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			if r.Header.Get("Authorization") == "Bearer go-subject-fallback" {
				_, _ = fmt.Fprint(w, `[null,false,{"email":17,"verified":"true","primary":true},{"email":"go-nonprimary@example.test","verified":true},{"email":"go-primary@example.test","primary":true,"verified":true}]`)
				return
			}
			if r.Header.Get("Authorization") == "Bearer go-broken-profile" {
				t.Error("an invalid upstream profile reached mailbox discovery")
				return
			}
			_, _ = fmt.Fprint(w, `[{"email":"go-unverified@example.test","primary":true},{"email":"go-verified@example.test","verified":true}]`)
		default:
			t.Error("GitHub fixture received an unexpected endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	cfg := github.Config{AuthorizeURL: srv.URL + "/go-authorize", TokenURL: srv.URL + "/go-token", ProfileURL: srv.URL + "/go-user?view=go-private", Registry: registry}
	unauthorized, err := github.New(cfg)
	if err != nil {
		t.Fatal("could not configure the GitHub fixture")
	}
	var setup *secrets.ConfigError
	if _, err := unauthorized.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge"}); !errors.As(err, &setup) ||
		!strings.Contains(err.Error(), "https://github.com/settings/developers") {
		t.Fatal("missing credentials did not surface the OAuth setup instructions")
	}
	cfg.ClientID, cfg.ClientSecret = "go-application", credential
	provider, err := github.New(cfg)
	if err != nil {
		t.Fatal("could not configure explicit GitHub application credentials")
	}
	for _, example := range []struct{ code, subject, email string }{
		{"go-private", "go-person", "go-verified@example.test"},
		{"go-legacy", "37", "go-public@example.test"},
	} {
		user, err := provider.Verify(t.Context(), oauth.Exchange{Code: example.code, Verifier: "go-verifier"})
		if err != nil || user.Subject != example.subject || user.Email != example.email || !user.EmailVerified || user.Username != "go-account@github" {
			t.Fatal("GitHub rejected a valid subject or lost the verified mailbox")
		}
	}
	fallback, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-subject-fallback", Verifier: "go-verifier"})
	if err != nil || fallback.Subject != "42" || fallback.Username != "42@github" || fallback.Name != "" ||
		fallback.Bio != "Go bio" || fallback.Avatar != "" || !fallback.EmailVerified || fallback.Email != "go-primary@example.test" {
		t.Fatal("GitHub did not fall back to the provider subject and skip malformed optional fields")
	}
	var providerData map[string]any
	public, err := json.Marshal(fallback)
	if err != nil || json.Unmarshal([]byte(fallback.ProfileData.JSON()), &providerData) != nil || providerData["id"] != float64(42) ||
		providerData["login"] != false || strings.Contains(string(public), "ProfileData") || strings.Contains(fmt.Sprintf("%#v", fallback), `"login"`) {
		t.Fatal("GitHub did not preserve its private raw profile or exposed it in JSON or logs")
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-broken-profile", Verifier: "go-verifier"}); err == nil || errors.Is(err, oauth.ErrRejected) {
		t.Fatal("GitHub classified a malformed upstream profile as a rejected grant")
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-rejected", Verifier: "go-verifier"}); !errors.Is(err, oauth.ErrRejected) {
		t.Fatal("GitHub did not classify the refused code as a rejected grant")
	}
	want := map[string]string{"getEmails": "Error", "getUserInfo": "OAuthResponseError", "exchangeCodeForTokens": "OAuthGrantRejected"}
	deadline := time.After(2 * time.Second)
	for len(want) > 0 {
		select {
		case event := <-telemetry:
			operation, _ := event.Properties["operation"].(string)
			if event.Name != "bond.failure" || event.Properties["bond"] != "oauth-github" ||
				want[operation] == "" || event.Properties["errorName"] != want[operation] || len(event.Properties) != 3 {
				t.Fatal("GitHub failure diagnostics lost their classification or included private details")
			}
			delete(want, operation)
		case <-deadline:
			t.Fatal("GitHub did not report every failed operation")
		}
	}
	t.Run("published_provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_GITHUB_OAUTH_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the published TypeScript GitHub OAuth package")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute path for the GitHub OAuth reference")
		}
		cmd := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedGitHubOAuth)
		cmd.Dir = fixture
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "OAUTH_GITHUB_CLIENT_ID=" + cfg.ClientID,
			"OAUTH_GITHUB_CLIENT_SECRET=" + credential, "OAUTH_GITHUB_AUTHORIZE_URL=" + cfg.AuthorizeURL,
			"OAUTH_GITHUB_TOKEN_URL=" + cfg.TokenURL, "OAUTH_GITHUB_USER_URL=" + cfg.ProfileURL,
			"OAUTH_GITHUB_EMAILS_URL=" + srv.URL + "/go-user/emails?view=go-private", "APP_ORIGIN=" + origin}
		if err := cmd.Run(); err != nil {
			t.Fatal("the published GitHub OAuth package did not match the authorization and callback fixture")
		}
	})
	cfg.EmailURL = "https://example.test/go-protected?api_key=" + credential
	encoded, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(encoded), credential) || strings.Contains(fmt.Sprintf("%#v %#v", cfg, provider), credential) {
		t.Fatal("GitHub configuration exposed its credential")
	}
}

type githubTelemetry chan analytics.Event

func (githubTelemetry) Identify(context.Context, analytics.User) error { return nil }
func (githubTelemetry) Page(context.Context, analytics.PageView) error { return nil }
func (events githubTelemetry) Track(_ context.Context, event analytics.Event) error {
	events <- event
	return nil
}

const publishedGitHubOAuth = `
import assert from 'node:assert/strict';
import {bond} from '@molecule/api-bond';
import {provider as transport} from '@molecule/api-http-fetch';
import {getAuthorizeUrl, oauthGithubSecretDefinitions, verify} from '@molecule/api-oauth-github';

bond('http', transport);
const url = new URL(getAuthorizeUrl({state: 'go-state', codeChallenge: 'go-challenge', redirectUri: process.env.APP_ORIGIN}));
assert.equal(url.pathname, '/go-authorize');
assert.equal(url.searchParams.get('state'), 'go-state');
assert.equal(url.searchParams.get('code_challenge'), 'go-challenge');
assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
assert.equal(url.searchParams.get('scope'), 'read:user user:email');
assert.equal(url.searchParams.get('client_id'), process.env.OAUTH_GITHUB_CLIENT_ID);
assert.equal(url.searchParams.get('redirect_uri'), process.env.APP_ORIGIN);
assert.equal(url.searchParams.has('client_secret'), false);
assert.deepEqual(oauthGithubSecretDefinitions.map(({key}) => key), ['OAUTH_GITHUB_CLIENT_ID', 'OAUTH_GITHUB_CLIENT_SECRET']);

const lookup = (code) => verify(code, 'go-verifier');
for (const [code, subject, email, username, bio] of [
  ['go-private', 'go-person', 'go-verified@example.test', 'go-account@github', undefined],
  ['go-legacy', '37', 'go-public@example.test', 'go-account@github', undefined],
  ['go-subject-fallback', '42', 'go-primary@example.test', '42@github', 'Go bio'],
]) {
  const user = await lookup(code);
  assert.deepEqual([user.oauthServer, user.oauthId, user.email, user.emailVerified, user.username, user.bio],
    ['github', subject, email, true, username, bio]);
  assert.equal(String(user.oauthData.id), subject);
}
await assert.rejects(() => lookup('go-broken-profile'));
assert.equal(await lookup('go-rejected'), null);
`
