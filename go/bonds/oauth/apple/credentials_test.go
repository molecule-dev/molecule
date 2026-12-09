package apple_test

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
	"github.com/molecule-dev/molecule/go/bonds/oauth/apple"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
)

const appleOrigin = "https://appleid.apple.com"

type signingProbe struct {
	client httpclient.Client
	status int
	code   string
}

func (probe *signingProbe) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	if request.Method != http.MethodPost || request.URL != appleOrigin+"/auth/token" || probe.status != 0 {
		return httpclient.Response{}, errors.New("Apple credential probe received an unexpected request")
	}
	response, err := probe.client.Do(ctx, request)
	probe.status = response.Status
	probe.code = "unclassified"
	var reply struct{ Error string }
	if json.Unmarshal(response.Body, &reply) == nil {
		switch reply.Error {
		case "invalid_client", "invalid_grant", "invalid_request", "unauthorized_client":
			probe.code = reply.Error
		}
	}
	return response, err
}

func TestAppleApplicationCredentialsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_OAUTH_CLIENTS") != "1" || os.Getenv("OAUTH_APPLE_CLIENT_ID") == "" {
		t.Skip("Apple application credential verification is opt-in")
	}
	if os.Getenv("OAUTH_APPLE_CLIENT_SECRET") == "" && (os.Getenv("OAUTH_APPLE_TEAM_ID") == "" ||
		os.Getenv("OAUTH_APPLE_KEY_ID") == "" || os.Getenv("OAUTH_APPLE_PRIVATE_KEY") == "") {
		t.Skip("Apple OAuth signing credentials are incomplete")
	}
	client, err := nethttp.New(nethttp.Config{BaseURL: appleOrigin, Timeout: 12 * time.Second, MaxResponseBytes: 32 << 10, RejectRedirects: true})
	if err != nil {
		t.Fatal("could not initialize the Apple credential probe transport")
	}
	redirect := os.Getenv("APP_ORIGIN")
	if !strings.HasPrefix(redirect, "https://") {
		redirect = "https://example.com/go-apple-oauth-fixture"
	}
	run := func(temporarySecret string) signingProbe {
		t.Helper()
		probe := signingProbe{client: client}
		provider, err := apple.New(apple.Config{ClientSecret: temporarySecret, RedirectURI: redirect,
			AuthorizeURL: appleOrigin + "/auth/authorize", TokenURL: appleOrigin + "/auth/token", JWKSURL: appleOrigin + "/auth/keys", HTTP: &probe})
		if err != nil {
			t.Fatal("could not configure Apple OAuth credential probe")
		}
		if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "go-" + rand.Text()}); err == nil {
			t.Fatal("Apple accepted a generated authorization code")
		}
		return probe
	}
	control := run("go-" + rand.Text())
	if control.code != "invalid_client" || control.status != 400 && control.status != 401 {
		t.Fatalf("synthetic Apple credential control returned %d %s", control.status, control.code)
	}
	actual := run("")
	if actual.status != 400 || actual.code != "invalid_grant" {
		t.Fatalf("configured Apple application probe returned %d %s", actual.status, actual.code)
	}
}
