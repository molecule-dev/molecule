package apple

import (
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestAppleApplicationCredentialsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_OAUTH_CLIENTS") != "1" || os.Getenv("OAUTH_APPLE_CLIENT_ID") == "" {
		t.Skip("Apple application credential verification is opt-in")
	}
	if os.Getenv("OAUTH_APPLE_CLIENT_SECRET") == "" && (os.Getenv("OAUTH_APPLE_TEAM_ID") == "" ||
		os.Getenv("OAUTH_APPLE_KEY_ID") == "" || os.Getenv("OAUTH_APPLE_PRIVATE_KEY") == "") {
		t.Skip("Apple OAuth signing credentials are incomplete")
	}
	client, err := nethttp.New(nethttp.Config{BaseURL: issuer, Timeout: 12 * time.Second, MaxResponseBytes: 32 << 10, RejectRedirects: true})
	if err != nil {
		t.Fatal("could not initialize the Apple credential probe transport")
	}
	provider, err := New(Config{ClientID: os.Getenv(clientIDKey), ClientSecret: os.Getenv("OAUTH_APPLE_CLIENT_SECRET"),
		TeamID: os.Getenv(teamIDKey), KeyID: os.Getenv(signingIDKey), PrivateKey: os.Getenv(privateKeyName),
		AuthorizeURL: issuer + "/auth/authorize", TokenURL: issuer + "/auth/token", JWKSURL: issuer + "/auth/keys", HTTP: client})
	if err != nil {
		t.Fatal("could not configure Apple OAuth")
	}
	verifiedSecret, err := provider.secret()
	if err != nil {
		t.Fatal("could not sign the Apple application authentication token")
	}
	// Apple's revocation endpoint accepts unknown tokens after client authentication.
	// Each probe generates its own dummy token. It never holds a user or project token.
	probe := func(credential string) (int, string) {
		body := url.Values{"client_id": {provider.clientID}, "client_secret": {credential},
			"token": {"go-generated-nonexistent-token-" + rand.Text()}, "token_type_hint": {"refresh_token"}}
		response, _ := client.Do(t.Context(), httpclient.Request{Method: http.MethodPost, URL: issuer + "/auth/revoke", Body: body.Encode(),
			Header: http.Header{"Accept": {"application/json"}, "Content-Type": {"application/x-www-form-urlencoded"}}})
		var reply struct{ Error string }
		if json.Unmarshal(response.Body, &reply) == nil {
			switch reply.Error {
			case "invalid_client", "invalid_grant", "invalid_request", "invalid_token", "unsupported_token_type", "unauthorized_client":
				return response.Status, reply.Error
			}
		}
		return response.Status, "unclassified"
	}
	controlStatus, controlCode := probe("go-" + rand.Text())
	actualStatus, actualCode := probe(verifiedSecret)
	if controlStatus == http.StatusOK && actualStatus == http.StatusOK {
		t.Skip("Apple returned the same success status for both nonexistent tokens; application authentication remains inconclusive")
	}
	if controlCode != "invalid_client" || controlStatus != 400 && controlStatus != 401 {
		t.Fatalf("Apple application credential control was inconclusive: synthetic %d %s, configured %d %s", controlStatus, controlCode, actualStatus, actualCode)
	}
	if actualStatus != 200 {
		t.Fatalf("configured Apple application credential returned %d %s", actualStatus, actualCode)
	}
}
