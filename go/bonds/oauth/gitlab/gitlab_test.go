package gitlab_test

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
	"github.com/molecule-dev/molecule/go/bonds/oauth/gitlab"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestGitLabSelfHostedRedirectAndProfileTrust(t *testing.T) {
	const identifier, credential = "go-gitlab-application", "go-synthetic-gitlab-secret"
	const origin, override = "https://example.test/go-app", "https://example.test/go-other"
	t.Setenv("APP_ORIGIN", origin)
	t.Setenv("OAUTH_GITLAB_CLIENT_ID", "")
	t.Setenv("OAUTH_GITLAB_CLIENT_SECRET", "")
	var profiles atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /go-token":
			if r.ParseForm() != nil || r.Form.Get("client_id") != identifier || r.Form.Get("client_secret") != credential ||
				r.Form.Get("code_verifier") != "go-verifier" || r.Form.Get("grant_type") != "authorization_code" {
				t.Error("GitLab did not bind the application credential and PKCE verifier")
			}
			code := r.Form.Get("code")
			if code == "go-first" && r.Form.Get("redirect_uri") != origin || code == "go-second" && r.Form.Get("redirect_uri") != override {
				t.Error("GitLab lost the fallback or selected callback URI")
			}
			if code == "go-redirect" {
				http.Redirect(w, r, "/go-unexpected", http.StatusTemporaryRedirect)
				return
			}
			if code == "go-rejected" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprint(w, `{"error":"invalid_grant"}`)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": code})
		case "GET /go-user":
			profiles.Add(1)
			switch r.Header.Get("Authorization") {
			case "Bearer go-first":
				_, _ = fmt.Fprint(w, `{"id":"go-person","username":"go-gitlab","email":"go-fixture@example.test","confirmed_at":"invalid"}`)
			case "Bearer go-second":
				_, _ = fmt.Fprint(w, `{"id":9007199254740992,"username":"go-gitlab"}`)
			case "Bearer go-confirmed":
				_, _ = fmt.Fprint(w, `{"id":42,"email":"go-confirmed@example.test","confirmed_at":"2026-12-07T09:00:00.001+02:00","name":"Go GitLab","bio":"Go notes","avatar_url":"https://example.test/go-photo"}`)
			case "Bearer go-impossible":
				_, _ = fmt.Fprint(w, `{"id":43,"email":"go-impossible@example.test","confirmed_at":"2026-12-07T09:00:00+24:00"}`)
			default:
				t.Error("GitLab profile was requested without an issued token")
				w.WriteHeader(http.StatusUnauthorized)
			}
		default:
			t.Error("GitLab transport followed an unexpected location")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	cfg := gitlab.Config{AuthorizeURL: srv.URL + "/go-authorize", TokenURL: srv.URL + "/go-token", ProfileURL: srv.URL + "/go-user"}
	provider, err := gitlab.New(cfg)
	if err != nil {
		t.Fatal("could not configure the isolated GitLab fixture")
	}
	var setup *secrets.ConfigError
	if _, err := provider.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge"}); !errors.As(err, &setup) ||
		setup.ErrorKey() != "config.notConfigured" || !strings.Contains(setup.Error(), "https://gitlab.com/-/user_settings/applications") {
		t.Fatal("missing GitLab application did not explain where to configure the credentials")
	}
	cfg.ClientID, cfg.ClientSecret = identifier, credential
	provider, err = gitlab.New(cfg)
	if err != nil {
		t.Fatal("isolated GitLab application credentials were rejected")
	}
	user, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-first", Verifier: "go-verifier"})
	if err != nil || user.Subject != "go-person" || user.EmailVerified || user.Email != "go-fixture@example.test" {
		t.Fatal("GitLab profile lost its identity or trusted an invalid confirmation")
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-second", Verifier: "go-verifier", RedirectURI: override}); !errors.Is(err, oauthwire.ErrUpstream) {
		t.Fatal("an invalid numeric GitLab subject was accepted or misclassified")
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-redirect", Verifier: "go-verifier"}); err == nil ||
		strings.Contains(err.Error(), credential) || profiles.Load() != 2 {
		t.Fatal("GitLab credentials followed a redirect or appeared in the error")
	}
	encoded, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(encoded), credential) || strings.Contains(fmt.Sprintf("%#v %#v", cfg, provider), credential) {
		t.Fatal("GitLab configuration exposed its credential")
	}
	for _, code := range []string{"go-confirmed", "go-impossible"} {
		profile, err := provider.Verify(t.Context(), oauth.Exchange{Code: code, Verifier: "go-verifier"})
		if err != nil || profile.Email != code+"@example.test" || profile.EmailVerified != (code == "go-confirmed") || profile.ProfileData.JSON() == "" {
			t.Fatal("GitLab did not verify valid timestamps and retain the private profile")
		}
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-rejected", Verifier: "go-verifier"}); !errors.Is(err, oauth.ErrRejected) {
		t.Fatal("GitLab did not classify an affirmatively rejected authorization code")
	}
	t.Run("published_provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_GITLAB_OAUTH_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the published TypeScript GitLab OAuth package")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute path for the GitLab OAuth reference")
		}
		cmd := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedGitLab)
		cmd.Dir = fixture
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "OAUTH_GITLAB_CLIENT_ID=" + identifier,
			"OAUTH_GITLAB_CLIENT_SECRET=" + credential, "APP_ORIGIN=" + origin, "OAUTH_GITLAB_AUTHORIZE_URL=" + cfg.AuthorizeURL,
			"OAUTH_GITLAB_TOKEN_URL=" + cfg.TokenURL, "OAUTH_GITLAB_USER_URL=" + cfg.ProfileURL}
		if err := cmd.Run(); err != nil {
			t.Fatal("the published GitLab provider did not match the self-hosted wire and identity checks")
		}
	})
}

const publishedGitLab = `
import assert from 'node:assert/strict';
import { setClient } from '@molecule/api-http';
import { provider } from '@molecule/api-http-fetch';
import { getAuthorizeUrl, verify } from '@molecule/api-oauth-gitlab';
setClient(provider);
const url = new URL(getAuthorizeUrl({state:'go-state',codeChallenge:'go-challenge',redirectUri:process.env.APP_ORIGIN}));
assert.equal(url.pathname,'/go-authorize');
for (const [name,value] of Object.entries({state:'go-state',code_challenge:'go-challenge',code_challenge_method:'S256',scope:'read_user',client_id:process.env.OAUTH_GITLAB_CLIENT_ID,redirect_uri:process.env.APP_ORIGIN})) assert.equal(url.searchParams.get(name),value);
assert.equal(url.searchParams.has('client_secret'),false);
const get=(code,uri)=>verify(code,'go-verifier',uri);
const profile=await get('go-first');
assert.deepEqual([profile.oauthId,profile.username,profile.emailVerified],['go-person','go-gitlab@gitlab',false]);
const confirmed=await get('go-confirmed');
assert.deepEqual([confirmed.oauthId,confirmed.username,confirmed.name,confirmed.bio,confirmed.emailVerified],['42','42@gitlab','Go GitLab','Go notes',true]);
assert.equal(confirmed.oauthData.id,42);
assert.equal((await get('go-impossible')).emailVerified,false);
await assert.rejects(get('go-second','https://example.test/go-other'));
assert.equal(await get('go-rejected'),null);
`

func TestGitLabAmbientCredentialsStayWithConfiguredEndpoints(t *testing.T) {
	var redirected atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected.Store(true)
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(other.Close)
	const home = "https://gitlab.example.test"
	const clientID = "go-configured-gitlab"
	t.Setenv("OAUTH_GITLAB_AUTHORIZE_URL", home+"/oauth/authorize")
	t.Setenv("OAUTH_GITLAB_TOKEN_URL", home+"/oauth/token")
	t.Setenv("OAUTH_GITLAB_USER_URL", home+"/api/v4/user")
	t.Setenv("OAUTH_GITLAB_CLIENT_ID", clientID)
	t.Setenv("OAUTH_GITLAB_CLIENT_SECRET", uuid.New())
	t.Setenv("APP_ORIGIN", "https://app.example.test")
	provider, err := gitlab.New(gitlab.Config{})
	if err != nil {
		t.Fatal("could not load the configured GitLab instance")
	}
	url, err := provider.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge"})
	if err != nil || url.Host != "gitlab.example.test" || url.Query().Get("client_id") != clientID {
		t.Fatal("configured GitLab instance lost its scoped environment bindings")
	}
	for _, overrides := range []gitlab.Config{
		{AuthorizeURL: other.URL}, {TokenURL: other.URL}, {ProfileURL: other.URL},
	} {
		provider, err := gitlab.New(overrides)
		if err != nil {
			t.Fatal("could not initialize unbound GitLab adapter")
		}
		var setup *secrets.ConfigError
		_, err = provider.Verify(t.Context(), oauth.Exchange{Code: "go-code", Verifier: "go-verifier"})
		if !errors.As(err, &setup) || redirected.Load() {
			t.Fatal("a GitLab endpoint override received ambient credentials")
		}
	}
}

func TestGitLabOAuthApplicationLive(t *testing.T) {
	clientID, secret := os.Getenv("OAUTH_GITLAB_CLIENT_ID"), os.Getenv("OAUTH_GITLAB_CLIENT_SECRET")
	if os.Getenv("MOLECULE_TEST_GITLAB_OAUTH") != "1" || clientID == "" || secret == "" {
		t.Skip("requires explicitly enabled GitLab application credentials")
	}
	const base = "https://gitlab.com"
	transport, err := nethttp.New(nethttp.Config{BaseURL: base, Timeout: 20 * time.Second, RejectRedirects: true})
	if err != nil {
		t.Fatal("could not configure the official GitLab endpoint")
	}
	for _, probe := range []struct {
		name, secret, code string
		want               error
	}{
		{"unissued_grant", secret, "invalid_grant", oauth.ErrRejected},
		{"invalid_client_control", uuid.New(), "invalid_client", oauthwire.ErrUpstream},
	} {
		t.Run(probe.name, func(t *testing.T) {
			observed := &gitLabTokenObservation{Client: transport}
			provider, err := gitlab.New(gitlab.Config{ClientID: clientID, ClientSecret: probe.secret, Client: observed,
				AuthorizeURL: base + "/oauth/authorize", TokenURL: base + "/oauth/token", ProfileURL: base + "/api/v4/user"})
			if err != nil {
				t.Fatal("could not initialize the GitLab application check")
			}
			_, err = provider.Verify(t.Context(), oauth.Exchange{
				Code: "go-" + uuid.New(), Verifier: uuid.New() + uuid.New(), RedirectURI: "https://example.invalid/go-gitlab-oauth",
			})
			if !errors.Is(err, probe.want) || observed.calls != 1 || observed.code != probe.code ||
				observed.status != http.StatusBadRequest && observed.status != http.StatusUnauthorized {
				reported := "UNCLASSIFIED"
				switch observed.code {
				case "invalid_client", "invalid_grant":
					reported = strings.ToUpper(observed.code)
				}
				t.Fatalf("GitLab did not distinguish an unissued grant from an invalid OAuth client (HTTP %d %s)", observed.status, reported)
			}
		})
	}
}

type gitLabTokenObservation struct {
	httpclient.Client
	calls, status int
	code          string
}

func (o *gitLabTokenObservation) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	if request.Method != http.MethodPost || request.URL != "https://gitlab.com/oauth/token" {
		return httpclient.Response{}, errors.New("GitLab probe is limited to the official token endpoint")
	}
	o.calls++
	response, err := o.Client.Do(ctx, request)
	o.status = response.Status
	var result struct {
		Code string `json:"error"`
	}
	if json.Unmarshal(response.Body, &result) == nil {
		o.code = result.Code
	}
	return response, err
}
