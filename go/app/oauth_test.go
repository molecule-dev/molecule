package app

import (
	"context"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/apikey"
)

func TestSQLiteOAuthHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-oauth.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite database")
	}
	oauthHTTP(t, pool, false)
}

func TestPostgreSQLOAuthHTTP(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		name := "go-schema"
		if legacy {
			name = "typescript-jsonb"
		}
		t.Run(name, func(t *testing.T) {
			pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
			if err != nil {
				t.Fatal("could not open isolated PostgreSQL database")
			}
			oauthHTTP(t, pool, legacy)
		})
	}
}

type oauthFixture struct {
	calls atomic.Int32
	t     *testing.T
}

func (p *oauthFixture) Authorize(params oauth.Authorization) (*url.URL, error) {
	return &url.URL{Scheme: "https", Host: "oauth.example.test", Path: "/authorize", RawQuery: url.Values{
		"state": {params.State}, "code_challenge": {params.Challenge}, "code_challenge_method": {"S256"}, "redirect_uri": {params.RedirectURI},
	}.Encode()}, nil
}

func (p *oauthFixture) Verify(_ context.Context, exchange oauth.Exchange) (oauth.User, error) {
	p.calls.Add(1)
	if exchange.Verifier == "go-forged-body-verifier" || exchange.RedirectURI == "https://bad.example.test/steal" ||
		(exchange.RedirectURI != "https://app.example.test/login?next=1" && exchange.RedirectURI != "https://app.example.test") {
		p.t.Error("OAuth exchange used a browser-provided verifier or redirect")
		return oauth.User{}, oauth.ErrRejected
	}
	switch exchange.Code {
	case "go-verified-claim":
		return oauth.User{Subject: "go-verified-subject", Username: "go-provider@fixture", Name: "Go Person", Email: " GO-OWNER@Example.Test ", EmailVerified: true,
			ProfileData: oauth.NewProfileData(json.RawMessage(`{"team":"go-owner-team","access_token":"go-credential"}`))}, nil
	case "go-unverified-claim":
		return oauth.User{Subject: "go-unverified-subject", Username: "go-outsider@fixture", Email: "go-owner@example.test"}, nil
	case "go-second-verified-identity":
		return oauth.User{Subject: "go-other-verified", Username: "go-outsider@fixture", Email: "go-owner@example.test", EmailVerified: true}, nil
	case "go-new-user", "go-profile-update":
		team := `{"team":"go-initial-team"}`
		if exchange.Code == "go-profile-update" {
			team = `{"team":"go-updated-team","nested":[{"clientSecret":"go-credential"}]}`
		}
		return oauth.User{Subject: "go-new-subject", Username: "go-new@fixture", Email: "go-new@example.test", EmailVerified: true,
			ProfileData: oauth.NewProfileData(json.RawMessage(team))}, nil
	default:
		return oauth.User{}, oauth.ErrRejected
	}
}

func oauthHTTP(t *testing.T, pool database.Pool, legacyJSONB bool) {
	t.Helper()
	clock := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	provider := &oauthFixture{t: t}
	legacy, err := oauth.NewProvider(oauth.ProviderConfig{ServerName: "legacy-adapter", Verify: provider.Verify})
	if err != nil {
		t.Fatal(err)
	}
	passwords, err := bcrypt.New(4)
	if err != nil {
		pool.Close()
		t.Fatal(err)
	}
	application, err := New(t.Context(), Config{Database: pool, JWTSecret: strings.Repeat("q", 40), Passwords: passwords, SecureCookies: true,
		OAuthOrigin: "https://app.example.test", OAuthProviders: map[string]oauth.Provider{"fixture": provider, "legacy-adapter": legacy},
		OAuthVerifiers: map[string]oauth.Verifier{"legacy-verifier": oauth.VerifyFunc(provider.Verify)}, Clock: func() time.Time { return clock }})
	if err != nil {
		pool.Close()
		t.Fatal(err)
	}
	defer application.Close()
	if legacyJSONB {
		if _, err := pool.Exec(t.Context(), `ALTER TABLE "users" ALTER COLUMN "oauthData" TYPE JSONB USING "oauthData"::JSONB`); err != nil {
			t.Fatal("could not use the published PostgreSQL OAuth profile column type")
		}
	}
	call := func(method, path, body, token string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, "https://app.example.test"+path, strings.NewReader(body))
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		if body != "" {
			request.Header.Set("Content-Type", "application/json")
		}
		for _, cookie := range cookies {
			request.AddCookie(cookie)
		}
		response := httptest.NewRecorder()
		application.ServeHTTP(response, request)
		return response
	}
	must := func(response *httptest.ResponseRecorder, expected int, key string) {
		t.Helper()
		var details struct {
			ErrorKey string `json:"errorKey"`
		}
		if key != "" {
			_ = json.Unmarshal(response.Body.Bytes(), &details)
		}
		if response.Code != expected || key != "" && details.ErrorKey != key {
			t.Fatalf("OAuth status %d and error key %q, want %d and %q", response.Code, details.ErrorKey, expected, key)
		}
	}
	type sessionData struct {
		AccessToken string
		Props       struct {
			ID, Email, Username string
			EmailVerified       bool
		}
	}
	identity := func(result *httptest.ResponseRecorder) sessionData {
		t.Helper()
		var data sessionData
		if err := json.Unmarshal(result.Body.Bytes(), &data); err != nil || data.AccessToken == "" || !isID(data.Props.ID) {
			t.Fatal("OAuth session response is missing authorization or user props")
		}
		return data
	}
	verifyProfileData := func(response *httptest.ResponseRecorder, userID, team string) {
		t.Helper()
		row, err := readOne(t.Context(), pool, `SELECT CAST("oauthData" AS TEXT) AS "oauthData" FROM "users" WHERE "id" = $1`, userID)
		content, _ := row["oauthData"].(string)
		var data map[string]any
		if err != nil || json.Unmarshal([]byte(content), &data) != nil || data["team"] != team || strings.Contains(content, "go-credential") {
			t.Fatal("OAuth did not store the private profile with credentials removed")
		}
		if text := response.Body.String(); strings.Contains(text, "oauthData") || strings.Contains(text, team) {
			t.Fatal("OAuth included private profile data in its public session response")
		}
	}
	start := func(redirect string) (string, []*http.Cookie) {
		t.Helper()
		result := call("GET", "/api/users/oauth/fixture?redirect_to="+url.QueryEscape(redirect), "", "")
		must(result, 302, "")
		destination, err := result.Result().Location()
		if err != nil || destination.Host != "oauth.example.test" {
			t.Fatal("authorization did not redirect to the bonded provider")
		}
		params := destination.Query()
		cookies := result.Result().Cookies()
		var verifier string
		for _, cookie := range cookies {
			if !strings.HasPrefix(cookie.Name, "__Host-") || !cookie.Secure || !cookie.HttpOnly || cookie.Path != "/" || cookie.Domain != "" || cookie.SameSite != http.SameSiteLaxMode || cookie.MaxAge != 300 {
				t.Fatal("OAuth authorization cookie is missing a required attribute")
			}
			if cookie.Name == "__Host-oauth_verifier" {
				verifier = cookie.Value
			}
		}
		hash := sha256.Sum256([]byte(verifier))
		if len(cookies) != 3 || verifier == "" || params.Get("state") == "" || params.Get("code_challenge_method") != "S256" ||
			params.Get("code_challenge") != base64.RawURLEncoding.EncodeToString(hash[:]) {
			t.Fatal("authorization did not issue correlated state and PKCE values")
		}
		if redirect == "/login?next=1" && params.Get("redirect_uri") != "https://app.example.test/login?next=1" ||
			redirect != "/login?next=1" && params.Get("redirect_uri") != "https://app.example.test" {
			t.Fatal("OAuth redirect path was not bound to the configured origin")
		}
		return params.Get("state"), cookies
	}
	callback := func(code, state string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
		return call("POST", "/api/users/log-in/oauth", fmt.Sprintf(`{"server":"fixture","code":%q,"state":%q,"codeVerifier":"go-forged-body-verifier","redirect_uri":"https://bad.example.test/steal"}`, code, state), "", cookies...)
	}
	old := call("POST", "/api/users", `{"username":"go-old","email":"go-owner@example.test","password":"go-fixture-passphrase"}`, "")
	must(old, 201, "")
	prior := identity(old)
	api := call("POST", "/api/api-keys", `{"name":"go-preclaim","scopes":["read"]}`, prior.AccessToken)
	must(api, 201, "")
	var apiResponse struct{ Token string }
	if json.Unmarshal(api.Body.Bytes(), &apiResponse) != nil || apiResponse.Token == "" {
		t.Fatal("could not prepare preexisting API credential")
	}
	must(call("GET", "/api/users/oauth/unknown", "", ""), 404, "user.error.oauthServerNotConfigured")
	must(call("GET", "/api/users/oauth/legacy-adapter", "", ""), 404, "user.error.oauthServerNotConfigured")
	must(call("GET", "/api/users/oauth/legacy-verifier", "", ""), 404, "user.error.oauthServerNotConfigured")
	state, cookies := start("/login?next=1")
	must(callback("go-verified-claim", "", cookies...), 403, "user.error.oauthStateMismatch")
	must(callback("go-verified-claim", state, &http.Cookie{Name: "__Host-oauth_state", Value: state}), 403, "user.error.oauthStateMismatch")
	if provider.calls.Load() != 0 {
		t.Fatal("callback reached the provider without verified state and PKCE cookies")
	}
	rejected, rejectedCookies := start("/%2fbad.example.test")
	must(callback("go-unverified-claim", rejected, rejectedCookies...), 409, "user.error.oauthEmailCollision")
	owner := callback("go-verified-claim", state, cookies...)
	must(owner, 200, "")
	current := identity(owner)
	if current.Props.ID != prior.Props.ID || !current.Props.EmailVerified || current.Props.Email != "go-owner@example.test" {
		t.Fatal("provider-verified mailbox owner did not claim the unverified account")
	}
	verifyProfileData(owner, current.Props.ID, "go-owner-team")
	must(callback("go-verified-claim", state, cookies...), 403, "user.error.oauthStateMismatch")
	must(call("GET", "/api/users/me", "", prior.AccessToken), 401, "resource.error.unauthorized")
	must(call("POST", "/api/users/log-in", `{"username":"go-old","password":"go-fixture-passphrase"}`, ""), 403, "user.error.invalidCredentials")
	keyService, err := bond.Require[*apikey.Service](application.Registry(), apikey.Category)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok, err := keyService.Verify(t.Context(), apiResponse.Token); err != nil || ok {
		t.Fatal("pre-claim API credential remained active")
	}
	state, cookies = start("/login?next=1")
	created := callback("go-new-user", state, cookies...)
	must(created, 200, "")
	fresh := identity(created)
	if fresh.Props.ID == current.Props.ID || fresh.Props.Username != "go-new" || !fresh.Props.EmailVerified {
		t.Fatal("new OAuth account did not use the provider's canonical identity")
	}
	verifyProfileData(created, fresh.Props.ID, "go-initial-team")
	state, cookies = start("/login?next=1")
	repeat := callback("go-profile-update", state, cookies...)
	must(repeat, 200, "")
	if identity(repeat).Props.ID != fresh.Props.ID {
		t.Fatal("same provider subject created a duplicate account")
	}
	verifyProfileData(repeat, fresh.Props.ID, "go-updated-team")
	state, cookies = start("/login?next=1")
	must(callback("go-second-verified-identity", state, cookies...), 409, "user.error.oauthEmailCollision")
	state, cookies = start("/login?next=1")
	var exchanges sync.WaitGroup
	results := make(chan int, 2)
	before := provider.calls.Load()
	for range 2 {
		exchanges.Go(func() {
			results <- callback("go-new-user", state, cookies...).Code
		})
	}
	exchanges.Wait()
	close(results)
	var accepted, denied int
	for code := range results {
		switch code {
		case http.StatusOK:
			accepted++
		case http.StatusForbidden:
			denied++
		}
	}
	if accepted != 1 || denied != 1 || provider.calls.Load() != before+1 {
		t.Fatal("concurrent OAuth callbacks did not consume state exactly once")
	}
	accountPath := "/api/users/" + fresh.Props.ID
	totpPath := accountPath + "/verify-two-factor"
	must(call("POST", totpPath, `{"action":"setup"}`, fresh.AccessToken), 400, "user.error.twoFactorPasswordRequired")
	must(call("PATCH", accountPath+"/password", `{"newPassword":"go-oauth-recovery-password"}`, fresh.AccessToken), 200, "")
	setup := call("POST", totpPath, `{"action":"setup"}`, fresh.AccessToken)
	must(setup, 200, "")
	var credentials struct{ Secret string }
	if err := json.Unmarshal(setup.Body.Bytes(), &credentials); err != nil {
		t.Fatal("the protected account could not initialize two-factor authentication")
	}
	secret, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(credentials.Secret)
	if err != nil || len(secret) == 0 {
		t.Fatal("the two-factor fixture did not produce a credential")
	}
	code := totpCode(secret, clock.Unix()/30)
	must(call("POST", totpPath, `{"action":"enable","token":"`+code+`"}`, fresh.AccessToken), 200, "")
	countDevices := func() int64 {
		t.Helper()
		row, err := readOne(t.Context(), pool, `SELECT COUNT(*) AS total FROM "devices" WHERE "userId" = $1`, fresh.Props.ID)
		total, ok := row["total"].(int64)
		if err != nil || !ok {
			t.Fatal("could not count the protected account's devices")
		}
		return total
	}
	deviceCount := countDevices()
	state, cookies = start("/login?next=1")
	blocked := callback("go-new-user", state, cookies...)
	must(blocked, 403, "user.error.twoFactorRequiresPassword")
	var refusal struct{ TwoFactorRequired bool }
	if err := json.Unmarshal(blocked.Body.Bytes(), &refusal); err != nil || !refusal.TwoFactorRequired ||
		blocked.Header().Get("Authorization") != "" || strings.Contains(blocked.Body.String(), "accessToken") || countDevices() != deviceCount {
		t.Fatal("the OAuth refusal issued credentials or created a device")
	}
	for _, cookie := range blocked.Result().Cookies() {
		name := strings.TrimPrefix(cookie.Name, "__Host-")
		if (name == "token" || name == "sessionId" || name == "mol_auth") && cookie.Value != "" {
			t.Fatal("the OAuth refusal issued a session cookie")
		}
	}
	must(call("GET", "/api/users/me", "", fresh.AccessToken), 200, "")
	clock = clock.Add(30 * time.Second)
	code = totpCode(secret, clock.Unix()/30)
	must(call("POST", "/api/users/log-in", `{"username":"go-new","password":"go-oauth-recovery-password","twoFactorToken":"`+code+`"}`, ""), 200, "")
	state, cookies = start("/login?next=1")
	clock = clock.Add(6 * time.Minute)
	must(callback("go-new-user", state, cookies...), 403, "user.error.oauthStateMismatch")
}
