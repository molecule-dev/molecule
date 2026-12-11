package conformance_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/oauth/github"
	"github.com/molecule-dev/molecule/go/bonds/oauth/gitlab"
	"github.com/molecule-dev/molecule/go/bonds/oauth/google"
	"github.com/molecule-dev/molecule/go/bonds/oauth/twitter"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
)

const (
	githubTokenURL  = "https://github.com/login/oauth/access_token"
	gitlabTokenURL  = "https://gitlab.com/oauth/token"
	googleTokenURL  = "https://www.googleapis.com/oauth2/v4/token"
	twitterTokenURL = "https://api.twitter.com/2/oauth2/token"
)

type oauthRejection struct {
	status int
	code   string
}

type oauthCredentialTransport struct {
	client    httpclient.Client
	tokenURL  string
	rejection oauthRejection
}

func (c *oauthCredentialTransport) Do(ctx context.Context, req httpclient.Request) (httpclient.Response, error) {
	if req.URL != c.tokenURL || req.Method != http.MethodPost {
		return httpclient.Response{}, errors.New("OAuth credential probe: unexpected operation")
	}
	response, err := c.client.Do(ctx, req)
	c.rejection = oauthRejection{status: response.Status, code: "unclassified"}
	var reply struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(response.Body, &reply) == nil {
		switch reply.Error {
		case "bad_verification_code", "incorrect_client_credentials", "invalid_client", "invalid_grant", "invalid_request", "unauthorized_client":
			c.rejection.code = reply.Error
		}
	}
	return response, err
}

func TestOAuthClientCredentialsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_OAUTH_CLIENTS") != "1" {
		t.Skip("requires explicitly enabled OAuth application credential probes")
	}
	t.Setenv("APP_ORIGIN", "")
	type vendor struct {
		name, prefix, endpoint string
		redirect               string
		valid, invalid         oauthRejection
		newProvider            func(string, string, httpclient.Client) (oauth.Provider, error)
	}
	for _, fixture := range []vendor{
		{"github", "OAUTH_GITHUB", githubTokenURL, "", oauthRejection{200, "bad_verification_code"}, oauthRejection{200, "incorrect_client_credentials"},
			func(id, secret string, client httpclient.Client) (oauth.Provider, error) {
				return github.New(github.Config{ClientID: id, ClientSecret: secret, TokenURL: githubTokenURL, Client: client})
			}},
		{"gitlab", "OAUTH_GITLAB", gitlabTokenURL, "http://127.0.0.1:41239/go-oauth-fixture", oauthRejection{400, "invalid_grant"}, oauthRejection{401, "invalid_client"},
			func(id, secret string, client httpclient.Client) (oauth.Provider, error) {
				return gitlab.New(gitlab.Config{ClientID: id, ClientSecret: secret, TokenURL: gitlabTokenURL, Client: client})
			}},
		{"google", "OAUTH_GOOGLE", googleTokenURL, "http://127.0.0.1:41239/go-oauth-fixture", oauthRejection{400, "invalid_grant"}, oauthRejection{401, "invalid_client"},
			func(id, secret string, client httpclient.Client) (oauth.Provider, error) {
				return google.New(google.Config{ClientID: id, ClientSecret: secret, TokenURL: googleTokenURL, Client: client})
			}},
		{"twitter", "OAUTH_TWITTER", twitterTokenURL, "http://127.0.0.1:41239/go-oauth-fixture", oauthRejection{400, "invalid_request"}, oauthRejection{401, "unauthorized_client"},
			func(id, secret string, client httpclient.Client) (oauth.Provider, error) {
				return twitter.New(twitter.Config{ClientID: id, ClientSecret: secret, TokenURL: twitterTokenURL, Client: client})
			}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			id := os.Getenv(fixture.prefix + "_CLIENT_ID")
			secret := os.Getenv(fixture.prefix + "_CLIENT_SECRET")
			if id == "" || secret == "" {
				t.Skip("OAuth application credential pair is absent")
			}
			transport, err := nethttp.New(nethttp.Config{Timeout: 12 * time.Second, MaxResponseBytes: 32 << 10, RejectRedirects: true})
			if err != nil {
				t.Fatal("could not configure the OAuth probe transport")
			}
			probe := func(credential string) oauthRejection {
				guard := &oauthCredentialTransport{client: transport, tokenURL: fixture.endpoint}
				provider, err := fixture.newProvider(id, credential, guard)
				if err != nil {
					t.Fatal("could not configure the OAuth probe provider")
				}
				_, err = provider.Verify(t.Context(), oauth.Exchange{
					Code: "go-" + rand.Text(), Verifier: "go-" + strings.Repeat("v", 50), RedirectURI: fixture.redirect,
				})
				if err == nil {
					t.Fatal("provider accepted a generated authorization code")
				}
				return guard.rejection
			}
			control := probe("go-" + rand.Text())
			if control != fixture.invalid {
				t.Fatalf("synthetic credential control returned %d %s", control.status, control.code)
			}
			actual := probe(secret)
			if actual != fixture.valid {
				t.Fatalf("configured application probe returned %d %s", actual.status, actual.code)
			}
		})
	}
}
