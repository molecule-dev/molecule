package google

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

func TestGoogleOAuthPublicContract(t *testing.T) {
	const clientID, clientSecret = "go-google-client", "go-google-fixture-credential"
	const redirect = "https://go.example.test/go-google-callback"
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /go-token":
			if r.ParseForm() != nil || r.Form.Get("client_id") != clientID || r.Form.Get("client_secret") != clientSecret ||
				r.Form.Get("grant_type") != "authorization_code" || r.Form.Get("redirect_uri") != redirect || r.Form.Get("code_verifier") != "go-verifier" {
				t.Error("Google token exchange changed form fields or lost PKCE")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			switch code := r.Form.Get("code"); code {
			case "go-denied":
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
			case "go-empty":
				_, _ = io.WriteString(w, `{}`)
			default:
				_ = json.NewEncoder(w).Encode(map[string]string{"access_token": code})
			}
		case "GET /go-user":
			switch r.Header.Get("Authorization") {
			case "Bearer go-modern":
				_, _ = io.WriteString(w, `{"sub":"go-modern-id","email":"go-modern@example.test","email_verified":true,"name":"Go Modern","picture":"https://go.example.test/go-avatar","hd":"go.example.test"}`)
			case "Bearer go-legacy":
				_, _ = io.WriteString(w, `{"sub":"go-legacy-id","email":"go-legacy@example.test","verified_email":true,"given_name":"Go","family_name":"Legacy"}`)
			case "Bearer go-unverified":
				_, _ = io.WriteString(w, `{"sub":"go-unverified-id","email":"go-unverified@example.test","verified_email":"true","email_verified":false}`)
			case "Bearer go-broken":
				_, _ = io.WriteString(w, `{"sub":42,"email_verified":true}`)
			default:
				w.WriteHeader(http.StatusForbidden)
			}
		default:
			t.Error("Google attempted an unexpected protocol request")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer fixture.Close()
	config := Config{ClientID: clientID, ClientSecret: clientSecret, AuthorizeURL: fixture.URL + "/go-authorize",
		TokenURL: fixture.URL + "/go-token", ProfileURL: fixture.URL + "/go-user", RedirectURI: redirect}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	authorize, err := provider.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge", RedirectURI: redirect})
	if err != nil || authorize.Path != "/go-authorize" || authorize.Query().Has("access_type") || authorize.Query().Has("client_secret") {
		t.Fatal("Google authorization requested broader access or lost the configured endpoint")
	}
	var users []oauth.User
	var profiles []json.RawMessage
	for i, code := range []string{"go-modern", "go-legacy", "go-unverified"} {
		user, err := provider.Verify(t.Context(), oauth.Exchange{Code: code, Verifier: "go-verifier"})
		if err != nil || user.Subject != code+"-id" || user.EmailVerified != (i < 2) || user.Username != code+"@example.test@google" {
			t.Fatal("Google lost the account ID or misclassified a verified mailbox")
		}
		users = append(users, user)
		profiles = append(profiles, json.RawMessage(user.ProfileData.JSON()))
	}
	for code, expected := range map[string]error{"go-denied": oauth.ErrRejected, "go-empty": oauth.ErrRejected, "go-broken": oauthwire.ErrUpstream} {
		if rejected, err := provider.Verify(t.Context(), oauth.Exchange{Code: code, Verifier: "go-verifier"}); !errors.Is(err, expected) ||
			strings.Contains(err.Error(), clientSecret) || rejected.Subject != "" {
			t.Fatalf("Google misclassified or exposed confidential details for fixture %s", code)
		}
	}
	t.Run("published_provider", func(t *testing.T) {
		path := os.Getenv("MOLECULE_TEST_GOOGLE_OAUTH_NODE_DIR")
		if path == "" {
			t.Skip("requires the published TypeScript Google OAuth package")
		}
		if !filepath.IsAbs(path) {
			t.Fatal("configure an absolute path for the Google OAuth reference")
		}
		parameters := make(map[string]string)
		for key, values := range authorize.Query() {
			parameters[key] = values[0]
		}
		input, err := json.Marshal(map[string]any{"query": parameters, "users": users, "profiles": profiles, "secrets": SecretDefinitions()})
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedGoogle)
		cmd.Dir = path
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "OAUTH_GOOGLE_CLIENT_ID=" + clientID, "OAUTH_GOOGLE_CLIENT_SECRET=" + clientSecret,
			"APP_ORIGIN=" + redirect, "OAUTH_GOOGLE_AUTHORIZE_URL=" + config.AuthorizeURL,
			"OAUTH_GOOGLE_TOKEN_URL=" + config.TokenURL, "OAUTH_GOOGLE_USER_URL=" + config.ProfileURL}
		stdout, err := cmd.Output()
		var native, reference any
		if err != nil || json.Unmarshal(input, &native) != nil || json.Unmarshal(stdout, &reference) != nil || !reflect.DeepEqual(native, reference) {
			t.Fatal("Google OAuth public identity, private claims, authorization or secret definitions differ from TypeScript")
		}
	})
}

const publishedGoogle = `
import assert from 'node:assert/strict';
import { setClient } from '@molecule/api-http';
import { provider } from '@molecule/api-http-fetch';
import { getAuthorizeUrl, verify, oauthGoogleSecretDefinitions as secrets } from '@molecule/api-oauth-google';
setClient(provider);
const query=Object.fromEntries(new URL(getAuthorizeUrl({state:'go-state',codeChallenge:'go-challenge',redirectUri:process.env.APP_ORIGIN})).searchParams);
const users=[], profiles=[];
const exchange=(code)=>verify(code,'go-verifier');
for (const code of ['go-modern','go-legacy','go-unverified']) {
  const user=await exchange(code);
  assert.equal(user.oauthServer,'google');
  users.push({Subject:user.oauthId,Username:user.username,Name:user.name??'',Bio:'',Avatar:user.avatar??'',Email:user.email??'',EmailVerified:user.emailVerified});
  profiles.push(user.oauthData);
}
assert.equal(await exchange('go-denied'),null);
assert.equal(await exchange('go-empty'),null);
await assert.rejects(exchange('go-broken'));
process.stdout.write(JSON.stringify({query,secrets,users,profiles}));
`
