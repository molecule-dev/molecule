package github_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/oauth/github"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestGitHubCallbackAndMailboxDiscovery(t *testing.T) {
	const credential = "go-synthetic-github-secret"
	const origin = "https://example.test/go-app"
	t.Setenv("APP_ORIGIN", origin)
	t.Setenv("OAUTH_GITHUB_CLIENT_ID", "")
	t.Setenv("OAUTH_GITHUB_CLIENT_SECRET", "")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /go-token":
			if r.ParseForm() != nil || r.Form.Get("redirect_uri") != origin || r.Form.Get("client_secret") != credential || r.Form.Get("code_verifier") != "go-verifier" {
				t.Error("authorized exchange lost its configured callback or verifier")
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": r.Form.Get("code")})
		case "GET /go-user":
			switch r.Header.Get("Authorization") {
			case "Bearer go-private":
				_, _ = fmt.Fprint(w, `{"id":"go-person","login":"go-account"}`)
			case "Bearer go-legacy":
				_, _ = fmt.Fprint(w, `{"id":37.0,"login":"go-account","email":"go-public@example.test"}`)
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
			_, _ = fmt.Fprint(w, `[{"email":"go-unverified@example.test","primary":true},{"email":"go-verified@example.test","verified":true}]`)
		default:
			t.Error("GitHub fixture received an unexpected endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	cfg := github.Config{AuthorizeURL: srv.URL + "/go-authorize", TokenURL: srv.URL + "/go-token", ProfileURL: srv.URL + "/go-user?view=go-private"}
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
	encoded, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(encoded), credential) || strings.Contains(fmt.Sprintf("%#v %#v", cfg, provider), credential) {
		t.Fatal("GitHub configuration exposed its credential")
	}
}
