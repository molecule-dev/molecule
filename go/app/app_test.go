package app

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/apikey"
	"github.com/molecule-dev/molecule/go/resources/deviceauthtoken"
	"github.com/molecule-dev/molecule/go/resources/follow"
)

type testResponse struct {
	*httptest.ResponseRecorder
	body object
}

func TestApplicationEnforcesRequiredBonds(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-required-bonds.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	config := Config{Database: pool, JWTSecret: strings.Repeat("x", 40), Resources: []Resource{},
		RequiredSingletons: []string{database.Category, "go-custom-required"}}
	application, err := New(t.Context(), config)
	var missing *bond.UnsatisfiedRequirements
	if application != nil || !errors.As(err, &missing) || !slices.Equal(missing.Missing, []string{"go-custom-required"}) {
		t.Fatal("application started with an unmet bond requirement or rejected the supplied database")
	}
	config.RequiredSingletons = []string{database.Category}
	var databaseBindings int
	config.BondSettings.Observe = func(event bond.Event) {
		if event.Operation == bond.Bonded && event.Category == database.Category {
			databaseBindings++
		}
	}
	application, err = New(t.Context(), config)
	if err != nil || application == nil {
		t.Fatal("correcting startup requirements could not reuse the caller-owned database")
	}
	t.Cleanup(func() { _ = application.Close() })
	if err := application.Registry().Validate(); err != nil {
		t.Fatal("started application was missing an explicit required provider")
	}
	if databaseBindings != 1 {
		t.Fatal("configured observer did not receive the startup database binding")
	}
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

func TestPGliteHTTPContract(t *testing.T) {
	pool, err := dbtest.PGlite(t, nil)
	if err != nil {
		t.Fatal("could not open the isolated PGlite app pool")
	}
	httpContract(t, pool)
}

func httpContract(t *testing.T, pool database.Pool) {
	t.Helper()
	startup, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	now := time.Unix(1_750_000_001, 0).UTC()
	outbox := new(capture.Provider)
	application, err := New(startup, Config{
		Emails: outbox, EmailFrom: mail.Address{Address: "go-reset@example.test"}, PasswordResetOrigin: "https://app.example.test",
		Database: pool, JWTSecret: strings.Repeat("x", 40), Clock: func() time.Time { return now },
		AllowedOrigins: []string{"https://app.example.test"},
		Resources:      []Resource{ResourceUser, ResourceDevice, ResourceDeviceAuthToken, ResourceAPIKey, ResourceBookmark, ResourceFollow},
	})
	cancel()
	if err != nil {
		pool.Close()
		t.Fatal(err)
	}
	defer application.Close()
	if !database.HasMigrator(application.Registry()) {
		t.Fatal("the selected database bond did not publish its migrator at startup")
	}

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
	if result := call("GET", "/api/devices/push/public-key", "", "", 404); result.body["errorKey"] != "device.error.pushNotConfigured" {
		t.Fatal("device push route did not report a missing provider")
	}
	call("POST", "/api/users", "", `{"username":"go-first","password":"case-example-1"}{}`, 400)
	first := call("POST", "/api/users", "", `{"username":"go-first","email":"go-first@example.test","password":"case-example-1","deviceName":"go-device"}`, 201)
	firstToken, _ := first.body["accessToken"].(string)
	firstProps, _ := first.body["props"].(map[string]any)
	firstID, _ := firstProps["id"].(string)
	if firstToken == "" || !isID(firstID) || firstProps["passwordHash"] != nil || firstProps["emailVerified"] != false {
		t.Fatal("invalid signup envelope")
	}
	nested := call("POST", "/api/users/log-in", "", `{"goCredentials":{"email":"go-first@example.test","password":"case-example-1"}}`, 400)
	message, _ := nested.body["error"].(string)
	if nested.body["errorKey"] != "user.error.credentialsNested" || !strings.Contains(message, `"goCredentials"`) || strings.Contains(message, "case-example-1") {
		t.Fatal("login did not report the credential envelope without exposing its values")
	}
	unrelated := call("POST", "/api/users/log-in", "", `{"props":{"title":"go-unrelated"}}`, 403)
	if unrelated.body["errorKey"] != "user.error.invalidCredentials" {
		t.Fatal("login classified an unrelated object as nested credentials")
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
	var current []struct{ ID string }
	if err = json.Unmarshal(devices.Body.Bytes(), &current); err != nil || len(current) != 1 || !isID(current[0].ID) {
		t.Fatal("devices response did not contain the active device id")
	}
	devicePath := "/api/devices/" + current[0].ID + "/auth-tokens"
	deviceService, err := bond.Require[*deviceauthtoken.Service](application.Registry(), deviceauthtoken.Category)
	if err != nil {
		t.Fatal(err)
	}
	issuedDevice := call("POST", devicePath, firstToken, `{"scopes":["device:read"]}`, 201)
	devicePlain, _ := issuedDevice.body["token"].(string)
	deviceRecord, _ := issuedDevice.body["deviceToken"].(map[string]any)
	deviceTokenID, _ := deviceRecord["id"].(string)
	if devicePlain == "" || deviceRecord["hashed_token"] != nil || !isID(deviceTokenID) {
		t.Fatal("device token issuance leaked its digest or omitted the plaintext")
	}
	if ip, present := deviceRecord["last_used_ip"]; !present || ip != nil ||
		deviceRecord["created_at"] != now.Format("2006-01-02T15:04:05.000Z") {
		t.Fatal("device token's nullable IP or millisecond timestamp differed from TypeScript")
	}
	if value, valid, err := deviceService.Verify(t.Context(), devicePlain); err != nil || !valid || value.DeviceID != current[0].ID {
		t.Fatal("device token verification failed")
	}
	if err = deviceService.RecordUse(t.Context(), deviceTokenID, net.ParseIP("192.0.2.1")); err != nil {
		t.Fatal("device token use could not be recorded")
	}
	if value, ok, err := deviceService.Verify(t.Context(), devicePlain); err != nil || !ok || value.LastUsedIP != "192.0.2.1" || value.LastUsedAt == nil {
		t.Fatal("device token usage metadata was lost")
	}

	second := call("POST", "/api/users", "", `{"username":"go-second","email":"go-second@example.test","password":"case-example-2"}`, 201)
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
	call("POST", "/api/api-keys/"+keyID+"/rotate", secondToken, "", 404)
	keyService, err := bond.Require[*apikey.Service](application.Registry(), apikey.Category)
	if err != nil {
		t.Fatal(err)
	}
	plain, _ := key.body["token"].(string)
	if value, ok, err := keyService.Verify(t.Context(), plain); err != nil || !ok || value.UserID != firstID {
		t.Fatal("API key verification lost its owner")
	}
	next := call("POST", "/api/api-keys/"+keyID+"/rotate", firstToken, "", 201)
	nextKey, _ := next.body["key"].(map[string]any)
	nextID, _ := nextKey["id"].(string)
	if !isID(nextID) || nextID == keyID {
		t.Fatal("API key rotation retained the old credential")
	}
	if _, ok, err := keyService.Verify(t.Context(), plain); err != nil || ok {
		t.Fatal("rotated API key remained valid")
	}
	call("DELETE", "/api/api-keys/"+nextID, firstToken, "", 204)
	call("GET", devicePath, secondToken, "", 401)
	call("DELETE", devicePath+"/"+deviceTokenID, secondToken, "", 401)
	deviceNext := call("POST", devicePath+"/"+deviceTokenID+"/rotate", firstToken, "", 201)
	if _, ok, err := deviceService.Verify(t.Context(), devicePlain); err != nil || ok {
		t.Fatal("rotated device credential remained valid")
	}
	deviceNewPlain, _ := deviceNext.body["token"].(string)
	if _, ok, err := deviceService.Verify(t.Context(), deviceNewPlain); err != nil || !ok {
		t.Fatal("replacement device credential could not be verified")
	}
	verifyCustomCredentials(t, keyService, deviceService, firstID, current[0].ID, now)

	bookmarkPath := "/api/bookmarks"
	unauthenticated := call("GET", bookmarkPath, "", "", 401)
	if unauthenticated.body["errorKey"] != "resource.error.unauthorized" {
		t.Fatal("bookmark must authenticate before reading")
	}
	invalidBookmark := call("POST", bookmarkPath, firstToken, `{"resourceType":false,"resourceId":"","folder":null}`, 400)
	if invalidBookmark.body["errorKey"] != "bookmark.error.validationFailed" ||
		invalidBookmark.body["error"] != "resourceType: Invalid input: expected string, received boolean, resourceId: Too small: expected string to have >=1 characters, folder: Invalid input: expected string, received null" {
		t.Fatal("bookmark validation response differed from the published schema")
	}
	firstBookmark := call("POST", bookmarkPath, firstToken, `{"resourceType":"article","resourceId":"go-ref","folder":"go-folder"}`, 201)
	secondBookmark := call("POST", bookmarkPath, firstToken, `{"resourceType":"article","resourceId":"go-ref","folder":"go-other"}`, 201)
	if firstBookmark.body["id"] == nil || firstBookmark.body["id"] != secondBookmark.body["id"] ||
		secondBookmark.body["folder"] != "go-folder" || firstBookmark.body["userId"] != firstID {
		t.Fatal("duplicate bookmark changed the persisted resource")
	}
	bookmarkList := call("GET", bookmarkPath+"?resourceType=article&folder=go-folder", firstToken, "", 200)
	if bookmarkList.body["total"] != float64(1) {
		t.Fatal("bookmark listing omitted the viewer’s resource")
	}
	if page := call("GET", bookmarkPath+"?limit=432more&offset=1more", firstToken, "", 200); page.body["limit"] != float64(432) || page.body["offset"] != float64(1) || page.body["total"] != float64(1) {
		t.Fatal("bookmark pagination differed from the TypeScript route")
	}
	if page := call("GET", bookmarkPath+"?limit=999", firstToken, "", 200); page.body["limit"] != float64(500) {
		t.Fatal("bookmark pagination exceeded the published limit")
	}
	folders := call("GET", bookmarkPath+"/folders", firstToken, "", 200)
	if !bytes.Contains(folders.Body.Bytes(), []byte(`"go-folder"`)) {
		t.Fatal("bookmark folder listing did not include the folder")
	}
	checkPath := bookmarkPath + "/check/article/go-ref"
	if result := call("GET", checkPath, secondToken, "", 200); result.body["bookmarked"] != false {
		t.Fatal("bookmark leaked from another user")
	}
	call("DELETE", bookmarkPath+"/article/go-ref", secondToken, "", 204)
	if result := call("GET", checkPath, firstToken, "", 200); result.body["bookmarked"] != true {
		t.Fatal("one user removed another user’s bookmark")
	}
	call("DELETE", bookmarkPath+"/article/go-ref", firstToken, "", 204)
	if result := call("GET", checkPath, firstToken, "", 200); result.body["bookmarked"] != false {
		t.Fatal("bookmark deletion did not persist")
	}
	longReference := "go-/" + strings.Repeat("🔒", 251)
	wireBody, err := json.Marshal(object{"resourceType": "go-article", "resourceId": longReference, "userId": firstID})
	if err != nil {
		t.Fatal(err)
	}
	polymorphic := call("POST", bookmarkPath, secondToken, string(wireBody), 201)
	if polymorphic.body["resourceId"] != longReference || polymorphic.body["folder"] != nil || polymorphic.body["userId"] == firstID {
		t.Fatal("bookmark did not preserve its own Unicode reference, empty folder and owner")
	}
	escapedReference := "/go-article/" + url.PathEscape(longReference)
	if result := call("GET", bookmarkPath+"/check"+escapedReference, secondToken, "", 200); result.body["bookmarked"] != true {
		t.Fatal("bookmark check failed to resolve an encoded resource reference")
	}
	call("DELETE", bookmarkPath+escapedReference, secondToken, "", 204)
	if result := call("GET", bookmarkPath+"/check"+escapedReference, secondToken, "", 200); result.body["bookmarked"] != false {
		t.Fatal("bookmark deletion failed to resolve an encoded resource reference")
	}

	followPath := "/api/follow/project/go-reference"
	followCheck := "/api/follow/check/project/go-reference"
	publicFollowers := "/api/project/go-reference/followers"
	call("GET", "/api/following", "", "", 401)
	if response := call("GET", publicFollowers, "", "", 200); response.body["total"] != float64(0) {
		t.Fatal("empty public followers response had an incorrect count")
	}
	firstFollow := call("POST", followPath, firstToken, "", 201)
	repeatFollow := call("POST", followPath, firstToken, "", 201)
	if firstFollow.body["id"] == nil || firstFollow.body["id"] != repeatFollow.body["id"] || firstFollow.body["targetId"] != "go-reference" ||
		firstFollow.body["targetType"] != "project" || firstFollow.body["followerId"] != firstID {
		t.Fatal("follow relationship lost its canonical reference or idempotency")
	}
	if response := call("GET", followCheck, secondToken, "", 200); response.body["following"] != false {
		t.Fatal("follow state leaked from a different owner")
	}
	if response := call("GET", publicFollowers+"?limit=99999&offset=1", "", "", 200); response.body["total"] != float64(1) ||
		response.body["limit"] != float64(500) || response.body["offset"] != float64(1) {
		t.Fatal("followers pagination lost the capped limit, offset or total")
	}
	if response := call("GET", "/api/following", firstToken, "", 200); response.body["total"] != float64(1) {
		t.Fatal("private following list omitted the viewer's relationship")
	}
	follows := follow.New(pool.(database.Stores).DataStore(), nil)
	lookup, endLookup := context.WithTimeout(t.Context(), 5*time.Second)
	ids, err := follows.FollowedIDs(lookup, firstID, "project", []string{"go-reference", "go-reference", "go-missing"})
	endLookup()
	_, found := ids["go-reference"]
	if err != nil || len(ids) != 1 || !found {
		t.Fatalf("batch follow lookup returned the wrong targets: %v", err)
	}
	call("DELETE", followPath, secondToken, "", 204)
	if response := call("GET", followCheck, firstToken, "", 200); response.body["following"] != true {
		t.Fatal("another viewer removed the stored follow")
	}
	call("DELETE", followPath, firstToken, "", 204)
	if response := call("GET", followCheck, firstToken, "", 200); response.body["following"] != false {
		t.Fatal("unfollow did not clear the viewer's state")
	}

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
	updateSecret := func(value any) {
		t.Helper()
		data := pool.(database.Stores).DataStore()
		result, err := data.UpdateMany(t.Context(), "usersSecrets", []database.Condition{{Field: "id", Operator: database.Equal, Value: firstID}},
			database.Record{"twoFactorSecret": value})
		if err != nil || result.Affected != 1 {
			t.Fatal("could not prepare the stored two-factor test state")
		}
	}
	updateSecret(nil)
	if result := call("POST", "/api/users/log-in", "", login+"}", 500); result.body["errorKey"] != "user.error.twoFactorVerificationUnavailable" {
		t.Fatal("missing configured two-factor secret returned the wrong error")
	}
	updateSecret("go-malformed-fixture")
	if result := call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+enableCode+`"}`, 500); result.body["errorKey"] != "user.error.twoFactorVerificationUnavailable" {
		t.Fatal("corrupt two-factor secret was reported as a user input failure")
	}
	updateSecret(secret)
	now = now.Add(30 * time.Second)
	nextCode := totpCode(secretBytes, now.Unix()/30)
	signIn := call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+nextCode+`"}`, 200)
	recentToken, _ := signIn.body["accessToken"].(string)
	call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+nextCode+`"}`, 403)
	legacyRaw := []byte("go-legacy!")
	updateSecret(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(legacyRaw))
	now = now.Add(30 * time.Second)
	legacyCode := totpCode(legacyRaw, now.Unix()/30)
	call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+legacyCode+`"}`, 200)
	call("POST", "/api/users/log-in", "", login+`,"twoFactorToken":"`+legacyCode+`"}`, 403)
	updateSecret(secret)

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

	call("POST", "/api/users/forgot-password", "", `{"email":"go-unknown@example.test"}`, 200)
	if len(outbox.Messages()) != 0 {
		t.Fatal("unknown account generated password reset mail")
	}
	readReset := func() string {
		t.Helper()
		call("POST", "/api/users/forgot-password", "", `{"email":"go-second@example.test"}`, 200)
		messages := outbox.Messages()
		if len(messages) != 1 || len(messages[0].To) != 1 || messages[0].To[0].Address != "go-second@example.test" {
			t.Fatal("password reset email lost its intended recipient")
		}
		pattern := regexp.MustCompile(`https://app\.example\.test/reset-password\?[^\s]+token=([a-f0-9]{64})`)
		parts := pattern.FindStringSubmatch(messages[0].Text)
		if len(parts) != 2 {
			t.Fatal("password reset link did not contain a valid credential")
		}
		outbox.Clear()
		return parts[1]
	}
	reset := readReset()
	body := `{"token":"` + reset + `","password":"go-changed-password"}`
	call("POST", "/api/users/reset-password", "", body, 200)
	call("GET", "/api/users/me", secondToken, "", 401)
	call("POST", "/api/users/reset-password", "", body, 401)
	call("POST", "/api/users/log-in", "", `{"props":{"username":"go-first","password":"go-irrelevant"},"username":"go-second","password":"go-changed-password"}`, 200)

	reset = readReset()
	credential := `{"username":"go-second","passwordResetToken":"` + reset + `"}`
	call("POST", "/api/users/log-in", "", credential, 200)
	call("POST", "/api/users/log-in", "", credential, 403)
	reset = readReset()
	now = now.Add(time.Hour + time.Second)
	call("POST", "/api/users/reset-password", "", `{"token":"`+reset+`","password":"go-expired-password"}`, 401)
}

func verifyCustomCredentials(t *testing.T, keys *apikey.Service, devices *deviceauthtoken.Service, userID, deviceID string, now time.Time) {
	t.Helper()
	const sharedPrefix = "go_custom_"
	const keyName = "go-custom-prefix-api-key"
	expires := now.Add(time.Hour)
	key, keyPlain, err := keys.IssueWithPrefix(t.Context(), userID, keyName, []string{"go:read"}, &expires, sharedPrefix)
	if err != nil || !strings.HasPrefix(keyPlain, sharedPrefix) || key.Masked != apikey.MaskPlaintextTokenWithPrefix(keyPlain, sharedPrefix) {
		t.Fatal("API key did not persist the application-selected prefix")
	}
	device, devicePlain, err := devices.IssueWithPrefix(t.Context(), deviceID, []string{"go:device"}, &expires, sharedPrefix)
	if err != nil || !strings.HasPrefix(devicePlain, sharedPrefix) || device.Masked != deviceauthtoken.MaskPlaintextTokenWithPrefix(devicePlain, sharedPrefix) {
		t.Fatal("device credential did not persist the application-selected prefix")
	}
	if err := keys.RecordUse(t.Context(), key.ID); err != nil {
		t.Fatal("API key usage could not be recorded")
	}
	if value, valid, err := keys.Verify(t.Context(), keyPlain); err != nil || !valid || value.ID != key.ID || value.LastUsedAt == nil {
		t.Fatal("issued custom API key could not be verified or lost its usage metadata")
	}
	if value, valid, err := devices.Verify(t.Context(), devicePlain); err != nil || !valid || value.ID != device.ID || value.DeviceID != deviceID {
		t.Fatal("issued custom device credential could not be verified")
	}
	if _, valid, err := keys.Verify(t.Context(), devicePlain); err != nil || valid {
		t.Fatal("API key verification crossed into the device credential family")
	}
	if _, valid, err := devices.Verify(t.Context(), keyPlain); err != nil || valid {
		t.Fatal("device credential verification crossed into the API key family")
	}
	replacement, plaintext, rotated, err := keys.Rotate(t.Context(), userID, key.ID)
	if err != nil || !rotated || !strings.HasPrefix(plaintext, apikey.DefaultPrefix) || replacement.Name != keyName ||
		replacement.ExpiresAt == nil || !replacement.ExpiresAt.Equal(expires) || len(replacement.Scopes) != 1 || replacement.Scopes[0] != "go:read" {
		t.Fatal("rotation did not restore the default prefix and preserve key settings")
	}
	wire, err := json.Marshal(replacement)
	var projected map[string]any
	if err != nil || json.Unmarshal(wire, &projected) != nil || projected["expires_at"] != expires.Format("2006-01-02T15:04:05.000Z") {
		t.Fatal("API key projection lost its typed millisecond expiration timestamp")
	}
	if _, valid, err := keys.Verify(t.Context(), keyPlain); err != nil || valid {
		t.Fatal("rotated custom API key remained valid")
	}
	if revoked, err := devices.Revoke(t.Context(), deviceID, device.ID); err != nil || !revoked {
		t.Fatal("custom device credential could not be revoked")
	}
	if _, valid, err := devices.Verify(t.Context(), devicePlain); err != nil || valid {
		t.Fatal("revoked custom device credential remained valid")
	}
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
