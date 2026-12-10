package slack

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

func TestSlackOAuthApplication(t *testing.T) {
	const clientID, confidential = "go-slack-client", "go-slack-fixture-credential"
	const callback = "https://go.example.test/go-slack-callback"
	var profiles atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /go-token":
			if r.ParseForm() != nil || r.Form.Get("client_id") != clientID || r.Form.Get("client_secret") != confidential ||
				r.Form.Get("grant_type") != "authorization_code" || r.Form.Get("code_verifier") != "go-verifier" || r.Form.Get("redirect_uri") != callback {
				t.Error("Slack OpenID token form lost its configuration, redirect or PKCE verifier")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			switch code := r.Form.Get("code"); code {
			case "go-denied":
				_, _ = io.WriteString(w, `{"ok":false,"error":"invalid_code"}`)
			case "go-used":
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"ok":false,"error":"code_already_used"}`)
			case "go-client-error":
				_, _ = io.WriteString(w, `{"ok":false,"error":"bad_client_secret"}`)
			case "go-refused-token":
				_, _ = io.WriteString(w, `{"ok":false,"access_token":"go-unused"}`)
			case "go-unsafe-token":
				_, _ = io.WriteString(w, `{"ok":true,"access_token":"go-invalid\r\n"}`)
			case "go-redirect":
				http.Redirect(w, r, "/go-unexpected", http.StatusTemporaryRedirect)
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "access_token": code})
			}
		case "GET /go-profile":
			profiles.Add(1)
			switch r.Header.Get("Authorization") {
			case "Bearer go-approved":
				_, _ = io.WriteString(w, `{"ok":true,"sub":"go-slack-subject","name":"Go Slack Member","picture":"https://go.example.test/go-picture","email":"go-slack@example.test","email_verified":true}`)
			case "Bearer go-alternate":
				_, _ = io.WriteString(w, `{"ok":true,"sub":"go-slack-secondary","given_name":"Go","family_name":"Alternate","email_verified":true,"https://slack.com/user_image_512":"https://go.example.test/go-fallback"}`)
			case "Bearer go-profile-failure":
				_, _ = io.WriteString(w, `{"ok":false,"sub":"go-ignored"}`)
			case "Bearer go-profile-invalid":
				_, _ = io.WriteString(w, `{"ok":true,"sub":123}`)
			default:
				t.Error("Slack userInfo received an unissued token")
				w.WriteHeader(http.StatusUnauthorized)
			}
		default:
			t.Error("the Slack client followed an unexpected URL")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	config := Config{ClientID: clientID, ClientSecret: confidential, AuthorizeURL: server.URL + "/go-authorize", TokenURL: server.URL + "/go-token", ProfileURL: server.URL + "/go-profile", RedirectURI: callback}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if output := fmt.Sprintf("%#v %v %#v %v", config, config, provider, provider); strings.Contains(output, confidential) {
		t.Fatal("Slack diagnostics included confidential application configuration")
	}
	params := oauth.Authorization{State: "go-state", Challenge: "go-challenge", RedirectURI: callback}
	authorize, err := provider.Authorize(params)
	if err != nil || authorize.Path != "/go-authorize" || authorize.Query().Get("scope") != "openid profile email" ||
		authorize.Query().Get("state") != "go-state" || authorize.Query().Get("code_challenge_method") != "S256" ||
		authorize.Query().Get("code_challenge") != "go-challenge" || authorize.Query().Get("client_id") != clientID ||
		authorize.Query().Get("response_type") != "code" || authorize.Query().Get("redirect_uri") != callback {
		t.Fatal("Slack authorization lost its redirect, state, scopes or PKCE")
	}
	if _, err := provider.Authorize(oauth.Authorization{Challenge: "go-challenge"}); err == nil {
		t.Fatal("Slack issued an authorization URL without state")
	}
	exchange := oauth.Exchange{Code: "go-approved", Verifier: "go-verifier"}
	approved, err := provider.Verify(t.Context(), exchange)
	approvedPrivate := approved.ProfileData
	approved.ProfileData = oauth.ProfileData{}
	if err != nil || approvedPrivate.JSON() == "" || approved != (oauth.User{Subject: "go-slack-subject", Username: "go-slack@example.test@slack", Name: "Go Slack Member",
		Avatar: "https://go.example.test/go-picture", Email: "go-slack@example.test", EmailVerified: true}) {
		t.Fatal("the Slack identity lost its verified subject, email or profile fields")
	}
	exchange.Code = "go-alternate"
	alternate, err := provider.Verify(t.Context(), exchange)
	alternatePrivate := alternate.ProfileData
	alternate.ProfileData = oauth.ProfileData{}
	if err != nil || alternatePrivate.JSON() == "" || alternate != (oauth.User{Subject: "go-slack-secondary", Username: "Go Alternate@slack", Name: "Go Alternate",
		Avatar: "https://go.example.test/go-fallback"}) {
		t.Fatal("Slack fallback fields treated a missing mailbox as verified")
	}
	for _, failure := range []struct {
		code string
		want error
	}{
		{"go-denied", oauth.ErrRejected}, {"go-used", oauth.ErrRejected}, {"go-refused-token", oauth.ErrRejected},
		{"go-client-error", oauthwire.ErrConfiguration}, {"go-unsafe-token", oauthwire.ErrUpstream},
		{"go-redirect", oauthwire.ErrUpstream}, {"go-profile-failure", oauthwire.ErrUpstream}, {"go-profile-invalid", oauthwire.ErrUpstream},
	} {
		exchange.Code = failure.code
		if user, err := provider.Verify(t.Context(), exchange); !errors.Is(err, failure.want) || user.Subject != "" || strings.Contains(err.Error(), confidential) {
			t.Fatalf("Slack did not safely classify fixture %s", failure.code)
		}
	}
	if profiles.Load() != 4 {
		t.Fatal("a refused, redirected or malformed token opened a Slack profile request")
	}
	t.Run("typescript_reference", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_SLACK_OAUTH_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the compiled TypeScript Slack OAuth reference")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute path for the Slack OAuth reference")
		}
		arguments := authorize.Query()
		query := make(map[string]string, len(arguments))
		for key := range arguments {
			query[key] = arguments.Get(key)
		}
		local, err := json.Marshal(map[string]any{"query": query, "secrets": SecretDefinitions(), "users": []oauth.User{approved, alternate},
			"profiles": []json.RawMessage{json.RawMessage(approvedPrivate.JSON()), json.RawMessage(alternatePrivate.JSON())}})
		if err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", typescriptSlack)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "OAUTH_SLACK_CLIENT_ID=" + clientID, "OAUTH_SLACK_CLIENT_SECRET=" + confidential,
			"OAUTH_SLACK_AUTHORIZE_URL=" + config.AuthorizeURL, "OAUTH_SLACK_TOKEN_URL=" + config.TokenURL,
			"OAUTH_SLACK_USER_URL=" + config.ProfileURL, "APP_ORIGIN=" + callback}
		stdout, err := command.Output()
		var native, reference any
		if err != nil || json.Unmarshal(local, &native) != nil || json.Unmarshal(stdout, &reference) != nil || !reflect.DeepEqual(native, reference) || profiles.Load() != 6 {
			t.Fatal("TypeScript Slack OAuth did not match the Go authorization and normalized identity results")
		}
	})
}

const typescriptSlack = `
import assert from 'node:assert/strict';
import {setClient} from '@molecule/api-http';
import {provider} from '@molecule/api-http-fetch';
import {getAuthorizeUrl, verify, oauthSlackSecretDefinitions as secrets} from './reference/index.js';
setClient(provider);
const query=Object.fromEntries(new URL(getAuthorizeUrl({state:'go-state',codeChallenge:'go-challenge',redirectUri:process.env.APP_ORIGIN})).searchParams);
const users=[];
const profiles=[];
for (const code of ['go-approved','go-alternate']) {
  const user=await verify(code,'go-verifier',process.env.APP_ORIGIN);
  assert.ok(user && user.oauthServer==='slack');
  users.push({Subject:user.oauthId,Username:user.username,Name:user.name??'',Bio:'',Avatar:user.avatar??'',Email:user.email??'',EmailVerified:user.emailVerified});
  profiles.push(user.oauthData);
}
for (const rejected of ['go-denied','go-used','go-refused-token']) assert.equal(await verify(rejected,'go-verifier'),null);
await assert.rejects(verify('go-client-error','go-verifier'),error=>!String(error).includes(process.env.OAUTH_SLACK_CLIENT_SECRET));
process.stdout.write(JSON.stringify({query,secrets,users,profiles}));
`
