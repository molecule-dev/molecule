package gitlab_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/oauth/gitlab"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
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
			_, _ = fmt.Fprint(w, `{"access_token":"go-gitlab-session"}`)
		case "GET /go-user":
			if r.Header.Get("Authorization") != "Bearer go-gitlab-session" {
				t.Error("GitLab profile was requested without the exchanged token")
			}
			if profiles.Add(1) == 1 {
				_, _ = fmt.Fprint(w, `{"id":"go-person","username":"go-gitlab","email":"go-fixture@example.test","confirmed_at":"invalid"}`)
			} else {
				_, _ = fmt.Fprint(w, `{"id":9007199254740992,"username":"go-gitlab"}`)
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
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-second", Verifier: "go-verifier", RedirectURI: override}); !errors.Is(err, oauth.ErrRejected) {
		t.Fatal("an invalid numeric GitLab subject was accepted")
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-redirect", Verifier: "go-verifier"}); err == nil ||
		strings.Contains(err.Error(), credential) || profiles.Load() != 2 {
		t.Fatal("GitLab credentials followed a redirect or appeared in the error")
	}
	encoded, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(encoded), credential) || strings.Contains(fmt.Sprintf("%#v %#v", cfg, provider), credential) {
		t.Fatal("GitLab configuration exposed its credential")
	}
}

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
