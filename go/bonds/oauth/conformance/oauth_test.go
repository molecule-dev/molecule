package conformance_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/oauth/github"
	"github.com/molecule-dev/molecule/go/bonds/oauth/google"
	"github.com/molecule-dev/molecule/go/core/oauth"
)

func TestOAuthVendorProtocols(t *testing.T) {
	const redirect = "https://app.example.test/login?next=1"
	t.Setenv("APP_ORIGIN", redirect)
	for _, fixture := range []struct {
		name, scope string
		new         func(string) (oauth.Provider, error)
	}{
		{"google", "openid email profile", func(base string) (oauth.Provider, error) {
			return google.New(google.Config{ClientID: "fixture-id", ClientSecret: "fixture-secret", AuthorizeURL: base + "/authorize", TokenURL: base + "/token", ProfileURL: base + "/user"})
		}},
		{"github", "read:user user:email", func(base string) (oauth.Provider, error) {
			return github.New(github.Config{ClientID: "fixture-id", ClientSecret: "fixture-secret", AuthorizeURL: base + "/authorize", TokenURL: base + "/token", ProfileURL: base + "/user"})
		}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/token":
					if r.Method != "POST" || r.URL.RawQuery != "" || r.ParseForm() != nil || r.PostForm.Get("client_id") != "fixture-id" ||
						r.PostForm.Get("client_secret") != "fixture-secret" || r.PostForm.Get("code_verifier") != "go-verifier" ||
						r.PostForm.Get("redirect_uri") != "https://app.example.test/login?next=1" || r.PostForm.Get("grant_type") != "authorization_code" {
						t.Error("OAuth token exchange lost its form, PKCE verifier, or callback URI")
						w.WriteHeader(400)
						return
					}
					switch r.PostForm.Get("code") {
					case "go-rejected":
						if fixture.name == "google" {
							w.WriteHeader(400)
							_, _ = w.Write([]byte(`{"error":"invalid_grant","error_description":"fixture-secret"}`))
						} else {
							_, _ = w.Write([]byte(`{"error":"bad_verification_code","error_description":"fixture-secret"}`))
						}
					case "go-unavailable":
						w.WriteHeader(503)
						_, _ = w.Write([]byte(`{"error":"fixture-secret"}`))
					default:
						_, _ = w.Write([]byte(`{"access_token":"fixture-access-token"}`))
					}
				case "/user":
					if r.Header.Get("Authorization") != "Bearer fixture-access-token" {
						t.Error("OAuth user info did not receive the scoped bearer header")
					}
					if fixture.name == "google" {
						_, _ = w.Write([]byte(`{"sub":"fixture-subject","name":"Go User","email":"go-user@example.test","email_verified":true}`))
					} else {
						_, _ = w.Write([]byte(`{"id":17,"login":"go-user","name":"Go User","email":"go-public@example.test"}`))
					}
				case "/user/emails":
					if fixture.name != "github" || r.Header.Get("Authorization") != "Bearer fixture-access-token" {
						t.Error("email discovery was not scoped to the GitHub request")
					}
					_, _ = w.Write([]byte(`[{"email":"go-unverified@example.test","primary":true,"verified":false},{"email":"go-other@example.test","verified":true},{"email":"go-user@example.test","primary":true,"verified":true}]`))
				default:
					t.Error("unexpected OAuth endpoint")
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			provider, err := fixture.new(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			authorizeURL, err := provider.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge", RedirectURI: redirect})
			if err != nil {
				t.Fatal(err)
			}
			parameters := authorizeURL.Query()
			if authorizeURL.Path != "/authorize" || parameters.Get("state") != "go-state" || parameters.Get("client_id") != "fixture-id" ||
				parameters.Get("scope") != fixture.scope || parameters.Get("redirect_uri") != redirect || parameters.Get("code_challenge_method") != "S256" ||
				parameters.Get("code_challenge") != "go-challenge" || parameters.Has("client_secret") {
				t.Fatal("OAuth authorization URL did not express the scoped code flow")
			}
			request := oauth.Exchange{Code: "go-code", Verifier: "go-verifier"}
			user, err := provider.Verify(t.Context(), request)
			wantUsername := "go-user@github"
			if fixture.name == "google" {
				wantUsername = "go-user@example.test@google"
			}
			if err != nil || user.Subject == "" || !user.EmailVerified || user.Email != "go-user@example.test" || user.Username != wantUsername || user.ProfileData.JSON() == "" {
				t.Fatalf("OAuth verification lost the stable subject or verified mailbox: %v", err)
			}
			request.Code = "go-rejected"
			if _, err := provider.Verify(t.Context(), request); !errors.Is(err, oauth.ErrRejected) || strings.Contains(err.Error(), "fixture-secret") {
				t.Fatal("rejected OAuth code lost its classification or leaked the response")
			}
			request.Code = "go-unavailable"
			if _, err := provider.Verify(t.Context(), request); err == nil || errors.Is(err, oauth.ErrRejected) || strings.Contains(err.Error(), "fixture-secret") {
				t.Fatal("vendor outage was classified as a rejected code or leaked the response")
			}
		})
	}
}
