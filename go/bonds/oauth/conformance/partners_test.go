package conformance_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/oauth/gitlab"
	"github.com/molecule-dev/molecule/go/bonds/oauth/microsoft"
	"github.com/molecule-dev/molecule/go/bonds/oauth/twitter"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

func TestGitLabMicrosoftAndXOAuth(t *testing.T) {
	const id, credential = "go-client", "go-fixture-secret"
	t.Setenv("APP_ORIGIN", "https://go.invalid/go-callback")
	type partner struct {
		name, scope, profile string
		want                 oauth.User
		basic                bool
		build                func(base string) (oauth.Provider, error)
	}
	partners := []partner{
		{"gitlab", "read_user", `{"id":27,"username":"go-gitlab","name":"Go GitLab","confirmed_at":"2026-12-07T08:30:00Z","email":"go-fixture@example.com","avatar_url":"https://go.invalid/go-gitlab"}`,
			oauth.User{Subject: "27", Username: "go-gitlab@gitlab", Name: "Go GitLab", Email: "go-fixture@example.com", EmailVerified: true, Avatar: "https://go.invalid/go-gitlab"}, false,
			func(base string) (oauth.Provider, error) {
				return gitlab.New(gitlab.Config{ClientID: id, ClientSecret: credential, AuthorizeURL: base + "/authorize", TokenURL: base + "/token", ProfileURL: base + "/profile"})
			}},
		{"microsoft", "openid email profile User.Read", `{"id":"go-graph-id","givenName":"Go","surname":"Microsoft","userPrincipalName":"go-graph@example.com","email_verified":true}`,
			oauth.User{Subject: "go-graph-id", Username: "go-graph@example.com@microsoft", Name: "Go Microsoft", Email: "go-graph@example.com"}, false,
			func(base string) (oauth.Provider, error) {
				return microsoft.New(microsoft.Config{ClientID: id, ClientSecret: credential, TenantID: "go-tenant", AuthorizeURL: base + "/authorize", TokenURL: base + "/token", ProfileURL: base + "/profile"})
			}},
		{"twitter", "users.read tweet.read", `{"data":{"id":"go-x-id","username":"go-x","name":"Go X","description":"Go profile","profile_image_url":"https://go.invalid/go_normal.jpg","email":"go-x@example.com","verified":true}}`,
			oauth.User{Subject: "go-x-id", Username: "go-x@twitter", Name: "Go X", Bio: "Go profile", Avatar: "https://go.invalid/go_400x400.jpg", Email: "go-x@example.com"}, true,
			func(base string) (oauth.Provider, error) {
				return twitter.New(twitter.Config{ClientID: id, ClientSecret: credential, AuthorizeURL: base + "/authorize", TokenURL: base + "/token", ProfileURL: base + "/profile"})
			}},
	}
	for _, fixture := range partners {
		t.Run(fixture.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method + " " + r.URL.Path {
				case "POST /token":
					if r.ParseForm() != nil || r.Form.Get("client_id") != id || r.Form.Get("redirect_uri") != "https://go.invalid/go-callback" ||
						r.Form.Get("code_verifier") != "go-verifier" || r.Form.Get("grant_type") != "authorization_code" {
						t.Error("token exchange changed PKCE or redirect binding")
					}
					if fixture.basic {
						user, pass, ok := r.BasicAuth()
						if !ok || user != id || pass != credential || r.Form.Has("client_secret") {
							t.Error("X credentials did not stay in Basic authorization")
						}
					} else if r.Form.Get("client_secret") != credential {
						t.Error("confidential client exchange omitted its form credential")
					}
					switch r.Form.Get("code") {
					case "go-rejected":
						w.WriteHeader(400)
						_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
						return
					case "go-x-expired":
						w.WriteHeader(400)
						_, _ = w.Write([]byte(`{"error":"invalid_request","error_description":"Value passed for the authorization code was invalid or expired."}`))
						return
					case "go-x-malformed":
						w.WriteHeader(400)
						_, _ = w.Write([]byte(`{"error":"invalid_request","error_description":"Missing unrelated parameter."}`))
						return
					}
					_, _ = w.Write([]byte(`{"access_token":"go-access-token"}`))
				case "GET /profile":
					if r.Header.Get("Authorization") != "Bearer go-access-token" {
						t.Error("provider did not use only the exchanged token for the profile")
					}
					if fixture.basic && r.URL.Query().Get("user.fields") != "description,profile_image_url" {
						t.Error("X profile request did not ask for appearance and description")
					}
					_, _ = w.Write([]byte(fixture.profile))
				default:
					t.Error("unrecognized OAuth fixture request")
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			provider, err := fixture.build(server.URL)
			if err != nil {
				t.Fatal("could not initialize OAuth fixture")
			}
			url, err := provider.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge", RedirectURI: "https://go.invalid/go-callback"})
			if err != nil {
				t.Fatal("could not generate authorize URL")
			}
			params := url.Query()
			if params.Get("state") != "go-state" || params.Get("scope") != fixture.scope || params.Get("code_challenge") != "go-challenge" ||
				params.Get("code_challenge_method") != "S256" || strings.Contains(url.String(), credential) || fixture.name == "microsoft" && params.Get("response_mode") != "query" {
				t.Fatal("authorize URL lost scope or exposed credentials")
			}
			exchange := oauth.Exchange{Code: "go-code", Verifier: "go-verifier"}
			user, err := provider.Verify(t.Context(), exchange)
			want := fixture.want
			if fixture.name == "gitlab" {
				want.ProfileData = oauth.NewProfileData([]byte(fixture.profile))
			}
			if fixture.name == "microsoft" {
				want.ProfileData = oauth.NewProfileData([]byte(`{"id":"go-graph-id","name":"Go Microsoft","email":"go-graph@example.com"}`))
			}
			if fixture.name == "twitter" {
				var profile struct{ Data json.RawMessage }
				if err := json.Unmarshal([]byte(fixture.profile), &profile); err != nil {
					t.Fatal(err)
				}
				want.ProfileData = oauth.NewProfileData(profile.Data)
			}
			if err != nil || user != want {
				t.Fatal("trusted provider identity or mailbox policy did not normalize correctly")
			}
			exchange.Code = "go-rejected"
			if _, err := provider.Verify(t.Context(), exchange); !errors.Is(err, oauth.ErrRejected) {
				t.Fatal("invalid grant was not mapped to stable rejection")
			}
			if fixture.name == "twitter" {
				exchange.Code = "go-x-expired"
				if _, err := provider.Verify(t.Context(), exchange); !errors.Is(err, oauth.ErrRejected) {
					t.Fatal("X misclassified an affirmatively expired code")
				}
				exchange.Code = "go-x-malformed"
				if _, err := provider.Verify(t.Context(), exchange); !errors.Is(err, oauthwire.ErrUpstream) || errors.Is(err, oauth.ErrRejected) {
					t.Fatal("an upstream X request error looked like a rejected user grant")
				}
				t.Run("published_provider", func(t *testing.T) {
					fixture := os.Getenv("MOLECULE_TEST_TWITTER_OAUTH_NODE_DIR")
					if fixture == "" {
						t.Skip("requires the published TypeScript X OAuth package")
					}
					if !filepath.IsAbs(fixture) {
						t.Fatal("configure an absolute path for the X OAuth reference")
					}
					cmd := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedTwitter)
					cmd.Dir = fixture
					cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "OAUTH_TWITTER_CLIENT_ID=" + id,
						"OAUTH_TWITTER_CLIENT_SECRET=" + credential, "APP_ORIGIN=https://go.invalid/go-callback",
						"OAUTH_TWITTER_AUTHORIZE_URL=" + server.URL + "/authorize", "OAUTH_TWITTER_TOKEN_URL=" + server.URL + "/token",
						"OAUTH_TWITTER_USER_URL=" + server.URL + "/profile"}
					if err := cmd.Run(); err != nil {
						t.Fatal("the published X OAuth provider did not match the native contract")
					}
				})
			}
		})
	}
}

const publishedTwitter = `
import assert from 'node:assert/strict';
import {setClient} from '@molecule/api-http';
import {provider} from '@molecule/api-http-fetch';
import {getAuthorizeUrl, verify} from '@molecule/api-oauth-twitter';
setClient(provider);
const url=new URL(getAuthorizeUrl({state:'go-state',codeChallenge:'go-challenge',redirectUri:process.env.APP_ORIGIN}));
assert.equal(url.searchParams.get('scope'),'users.read tweet.read');
assert.equal(url.searchParams.get('code_challenge_method'),'S256');
assert.equal(url.searchParams.has('client_secret'),false);
const run=(code)=>verify(code,'go-verifier');
const profile=await run('go-code');
assert.deepEqual([profile.oauthId,profile.username,profile.name,profile.bio,profile.avatar,profile.email,profile.emailVerified],
  ['go-x-id','go-x@twitter','Go X','Go profile','https://go.invalid/go_400x400.jpg','go-x@example.com',false]);
assert.equal(profile.oauthData.id,'go-x-id');
assert.equal(profile.oauthData.profile_image_url,'https://go.invalid/go_normal.jpg');
assert.equal(await run('go-rejected'),null);
assert.equal(await run('go-x-expired'),null);
await assert.rejects(run('go-x-malformed'));
`
