package app

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

type testResponse struct {
	*httptest.ResponseRecorder
	body object
}

func TestSQLiteHTTPContract(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-app-test.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	httpContract(t, pool)
}

func TestPostgreSQLHTTPContract(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL pool")
	}
	httpContract(t, pool)
}

func httpContract(t *testing.T, pool database.Pool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	now := time.Unix(1_750_000_001, 0).UTC()
	application, err := New(ctx, Config{
		Database: pool, JWTSecret: strings.Repeat("x", 40), Clock: func() time.Time { return now },
		AllowedOrigins: []string{"https://app.example.test"},
	})
	if err != nil {
		pool.Close()
		t.Fatal(err)
	}
	defer application.Close()

	call := func(method, path, token, body string, status int) testResponse {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		if body != "" {
			r.Header.Set("Content-Type", "application/json")
		}
		response := httptest.NewRecorder()
		application.ServeHTTP(response, r)
		if response.Code != status {
			var failure struct{ ErrorKey string }
			json.Unmarshal(response.Body.Bytes(), &failure)
			t.Fatalf("%s %s status %d, want %d (translation key %q)", method, path, response.Code, status, failure.ErrorKey)
		}
		var payload object
		if bytes.HasPrefix(response.Body.Bytes(), []byte("{")) {
			if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
				t.Fatal(err)
			}
		}
		return testResponse{response, payload}
	}

	call("GET", "/health/live", "", "", 200)
	call("GET", "/health/ready", "", "", 200)
	call("POST", "/api/users", "", `{"username":"go-first","password":"case-example-1"}{}`, 400)
	first := call("POST", "/api/users", "", `{"username":"go-first","email":"go-first@example.test","password":"case-example-1","deviceName":"go-device"}`, 201)
	firstToken, _ := first.body["accessToken"].(string)
	firstProps, _ := first.body["props"].(map[string]any)
	firstID, _ := firstProps["id"].(string)
	if firstToken == "" || !isID(firstID) || firstProps["passwordHash"] != nil || firstProps["emailVerified"] != false {
		t.Fatal("invalid signup envelope")
	}
	var browserToken *http.Cookie
	for _, cookie := range first.Result().Cookies() {
		if cookie.Name == "token" {
			browserToken = cookie
		}
	}
	if browserToken == nil || !browserToken.HttpOnly || browserToken.SameSite != http.SameSiteLaxMode ||
		browserToken.Path != "/" || browserToken.Secure || browserToken.MaxAge != int(sessionLifetime.Seconds()) {
		t.Fatal("unexpected session cookie attributes")
	}
	cookieRequest := httptest.NewRequest("GET", "/api/users/me", nil)
	cookieRequest.AddCookie(browserToken)
	cookieResponse := httptest.NewRecorder()
	application.ServeHTTP(cookieResponse, cookieRequest)
	if cookieResponse.Code != 200 || bytes.Contains(cookieResponse.Body.Bytes(), []byte("accessToken")) {
		t.Fatal("cookie session leaked its token or could not read its profile")
	}
	crossSite := httptest.NewRequest("PATCH", "/api/users/"+firstID, strings.NewReader(`{"name":"untrusted"}`))
	crossSite.AddCookie(browserToken)
	crossSite.Header.Set("Origin", "https://other.example.test")
	crossResult := httptest.NewRecorder()
	application.ServeHTTP(crossResult, crossSite)
	if crossResult.Code != 401 {
		t.Fatal("untrusted origin was allowed to write using a cookie")
	}
	preflight := httptest.NewRequest("OPTIONS", "/api/users/me", nil)
	preflight.Header.Set("Origin", "https://app.example.test")
	preflight.Header.Set("Access-Control-Request-Method", "GET")
	preflightResult := httptest.NewRecorder()
	application.ServeHTTP(preflightResult, preflight)
	if preflightResult.Code != 204 || preflightResult.Header().Get("Access-Control-Allow-Credentials") != "true" ||
		preflightResult.Header().Get("Access-Control-Allow-Origin") != "https://app.example.test" {
		t.Fatal("credentialed CORS preflight failed")
	}
	call("GET", "/users/me", firstToken, "", 200)
	call("PATCH", "/api/users/"+firstID, firstToken, `{"name":"Go Test","bio":"updated"}`, 200)
	devices := call("GET", "/api/devices", firstToken, "", 200)
	if !bytes.Contains(devices.Body.Bytes(), []byte(`"isCurrent":true`)) {
		t.Fatal("devices response did not mark the active device")
	}

	second := call("POST", "/api/users", "", `{"username":"go-second","password":"case-example-2"}`, 201)
	secondToken, _ := second.body["accessToken"].(string)
	call("GET", "/api/users/"+firstID, secondToken, "", 401)
	key := call("POST", "/api/api-keys", firstToken, `{"name":"go-contract","scopes":["read"]}`, 201)
	keyInfo, _ := key.body["key"].(map[string]any)
	keyID, _ := keyInfo["id"].(string)
	if !isID(keyID) || keyInfo["hashed_token"] != nil || key.body["token"] == nil {
		t.Fatal("API key response omitted one-time plaintext or leaked its hash")
	}
	foreign := call("GET", "/api/api-keys", secondToken, "", 200)
	if foreign.body["total"] != float64(0) {
		t.Fatal("key listing leaked another account")
	}
	call("DELETE", "/api/api-keys/"+keyID, secondToken, "", 404)
	call("DELETE", "/api/api-keys/"+keyID, firstToken, "", 204)

	totpURL := "/api/users/" + firstID + "/verify-two-factor"
	setup := call("POST", totpURL, firstToken, `{"action":"setup"}`, 200)
	secret, _ := setup.body["secret"].(string)
	secretBytes, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(secret)
	if err != nil || len(secretBytes) != 20 {
		t.Fatal("invalid TOTP setup secret")
	}
	enableCode := totpCode(secretBytes, now.Unix()/30)
	call("POST", totpURL, firstToken, `{"action":"enable","token":"`+enableCode+`"}`, 200)
	login := `{"username":"go-first","password":"case-example-1"`
	call("POST", "/api/users/log-in", "", login+"}", 206)
	call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+enableCode+`"}`, 403)
	now = now.Add(30 * time.Second)
	nextCode := totpCode(secretBytes, now.Unix()/30)
	signIn := call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+nextCode+`"}`, 200)
	recentToken, _ := signIn.body["accessToken"].(string)
	call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+nextCode+`"}`, 403)

	now = now.Add(31 * time.Minute)
	refresh := call("GET", "/api/users/me", recentToken, "", 200)
	rotated, _ := refresh.body["accessToken"].(string)
	if rotated == "" || rotated == recentToken || refresh.Header().Get("Authorization") != "Bearer "+rotated {
		t.Fatal("stale bearer was not refreshed")
	}
	call("POST", "/api/users/logout", rotated, "", 200)
	call("GET", "/api/users/me", rotated, "", 401)
	call("GET", "/api/users/me", recentToken, "", 401)
	call("GET", "/api/users/me", firstToken, "", 200)
}

func totpCode(key []byte, step int64) string {
	var counter [8]byte
	binary.BigEndian.PutUint64(counter[:], uint64(step))
	probe := hmac.New(sha1.New, key)
	_, _ = probe.Write(counter[:])
	mac := probe.Sum(nil)
	offset := mac[len(mac)-1] & 15
	code := binary.BigEndian.Uint32(mac[offset:offset+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", code%1_000_000)
}
