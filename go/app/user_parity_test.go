package app

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	emailcapture "github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/entitlements"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

type parityAnalyticsRecorder struct {
	mu         sync.Mutex
	events     []analytics.Event
	identifies []analytics.User
}

func (r *parityAnalyticsRecorder) Track(_ context.Context, event analytics.Event) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, event)
	return nil
}

func (r *parityAnalyticsRecorder) Identify(_ context.Context, user analytics.User) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.identifies = append(r.identifies, user)
	return nil
}

func (*parityAnalyticsRecorder) Page(context.Context, analytics.PageView) error { return nil }

func (r *parityAnalyticsRecorder) hasEvent(name string, check func(analytics.Event) bool) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, ev := range r.events {
		if ev.Name == name && (check == nil || check(ev)) {
			return true
		}
	}
	return false
}

func (r *parityAnalyticsRecorder) hasIdentify(userID, email, name string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, u := range r.identifies {
		if u.UserID == userID && u.Email == email && u.Name == name {
			return true
		}
	}
	return false
}

type parityPushDelivery struct {
	subscription pushnotifications.Subscription
	payload      pushnotifications.Payload
}

type parityPushCapture struct {
	mu         sync.Mutex
	deliveries []parityPushDelivery
}

func (*parityPushCapture) Configure(*pushnotifications.VAPIDConfig) error { return nil }
func (p *parityPushCapture) Send(_ context.Context, sub pushnotifications.Subscription, payload pushnotifications.Payload, _ *pushnotifications.Options) (pushnotifications.Result, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.deliveries = append(p.deliveries, parityPushDelivery{subscription: sub, payload: payload})
	return pushnotifications.Result{StatusCode: 201}, nil
}
func (p *parityPushCapture) SendMany(ctx context.Context, subs []pushnotifications.Subscription, payload pushnotifications.Payload, opts *pushnotifications.Options) []pushnotifications.BatchResult {
	return pushnotifications.SendMany(ctx, p, subs, payload, opts)
}
func (*parityPushCapture) GenerateVAPIDKeys() (pushnotifications.VAPIDKeys, error) {
	return pushnotifications.VAPIDKeys{PublicKey: "pub", PrivateKey: "priv"}, nil
}
func (*parityPushCapture) PublicKey() string { return "pub" }

func TestUserSelfAliasProfilePlanAndValidationParity(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "user-parity.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	recorder := &parityAnalyticsRecorder{}
	pushSpy := &parityPushCapture{}
	f := newResourceFixture(t, Config{
		Database:          pool,
		Clock:             func() time.Time { return now },
		Resources:         []Resource{ResourceUser, ResourceDevice, ResourcePayment},
		Analytics:         recorder,
		PushNotifications: pushSpy,
		BillingPlans: []payments.Plan{
			{Key: "pro", Platform: "stripe", PriceIDs: []string{"price_pro"}, Title: "Pro"},
		},
	})
	t.Cleanup(func() { _ = f.runtime.Close() })

	// 1. Interpolated password errors (no raw {{min}} / {{max}} placeholders).
	shortResp := f.call(400, "POST", "/api/users", "", `{"username":"shortpw","password":"123"}`)
	if !strings.Contains(shortResp.Body.String(), "8") || strings.Contains(shortResp.Body.String(), "{{min}}") {
		t.Fatalf("passwordTooShort did not interpolate {{min}}: %s", shortResp.Body.String())
	}
	longResp := f.call(400, "POST", "/api/users", "", fmt.Sprintf(`{"username":"longpw","password":%q}`, strings.Repeat("x", 73)))
	if !strings.Contains(longResp.Body.String(), "72") || strings.Contains(longResp.Body.String(), "{{max}}") {
		t.Fatalf("passwordTooLong did not interpolate {{max}}: %s", longResp.Body.String())
	}

	// 2. Strict email validation rejects "a.b@localhost" (dot in local-part only).
	badEmail := f.call(400, "POST", "/api/users", "", `{"username":"badmail","email":"a.b@localhost","password":"valid-password-1"}`)
	if !strings.Contains(badEmail.Body.String(), `"user.error.emailInvalid"`) {
		t.Fatalf("expected emailInvalid for a.b@localhost, got: %s", badEmail.Body.String())
	}

	// 3. Signup calls analytics.Identify with email and name.
	signupResp := f.call(201, "POST", "/api/users", "", `{"username":"alice","name":"Alice Smith","email":"alice@example.test","password":"valid-password-1","deviceName":"Phone"}`)
	var created struct {
		AccessToken string `json:"accessToken"`
		Props       struct {
			ID string `json:"id"`
		} `json:"props"`
	}
	if err := json.Unmarshal(signupResp.Body.Bytes(), &created); err != nil || created.AccessToken == "" {
		t.Fatalf("signup decode failed: %v", err)
	}
	if !recorder.hasIdentify(created.Props.ID, "alice@example.test", "Alice Smith") {
		t.Fatalf("expected analytics.Identify on signup for %s", created.Props.ID)
	}

	// 4. GET /api/users/me and GET /api/users/{id} include plan info (free default, active paid, expired paid).
	checkPlan := func(path string, wantKey string, wantExpired, wantAutoRenews bool) {
		t.Helper()
		resp := f.call(200, "GET", path, created.AccessToken, "")
		var body struct {
			Plan *struct {
				Key        string  `json:"planKey"`
				IsExpired  bool    `json:"isExpired"`
				ExpiresAt  *string `json:"expiresAt"`
				AutoRenews bool    `json:"autoRenews"`
			} `json:"plan"`
			HasPendingTwoFactor bool `json:"hasPendingTwoFactor"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &body); err != nil || body.Plan == nil {
			t.Fatalf("GET %s missing plan payload: %s", path, resp.Body.String())
		}
		if body.Plan.Key != wantKey || body.Plan.IsExpired != wantExpired || body.Plan.AutoRenews != wantAutoRenews {
			t.Fatalf("GET %s plan=%+v, want key=%q expired=%v autoRenews=%v", path, body.Plan, wantKey, wantExpired, wantAutoRenews)
		}
	}
	checkPlan("/api/users/me", "", false, false)
	checkPlan("/api/users/"+created.Props.ID, "", false, false)

	future := now.Add(24 * time.Hour).UTC().Format(time.RFC3339Nano)
	if _, err := pool.Exec(t.Context(), `UPDATE "users" SET "planKey" = $1, "planExpiresAt" = $2, "planAutoRenews" = TRUE WHERE "id" = $3`, "pro", future, created.Props.ID); err != nil {
		t.Fatal(err)
	}
	checkPlan("/api/users/me", "pro", false, true)

	past := now.Add(-24 * time.Hour).UTC().Format(time.RFC3339Nano)
	if _, err := pool.Exec(t.Context(), `UPDATE "users" SET "planExpiresAt" = $1, "planAutoRenews" = FALSE WHERE "id" = $2`, past, created.Props.ID); err != nil {
		t.Fatal(err)
	}
	checkPlan("/api/users/"+created.Props.ID, "pro", true, false)

	// 5. :id == "me" alias works across self-scoped routes (PATCH profile, password, 2FA setup, plan).
	patchMe := f.call(200, "PATCH", "/api/users/me", created.AccessToken, `{"name":"Alice Renamed"}`)
	if !strings.Contains(patchMe.Body.String(), `"Alice Renamed"`) {
		t.Fatalf("PATCH /users/me did not update profile: %s", patchMe.Body.String())
	}
	f.call(200, "PATCH", "/api/users/me/plan", created.AccessToken, `{"planKey":""}`)
	f.call(200, "POST", "/api/users/me/verify-two-factor", created.AccessToken, `{"action":"setup"}`)
	meAfterTOTP := f.call(200, "GET", "/api/users/me", created.AccessToken, "")
	if !strings.Contains(meAfterTOTP.Body.String(), `"hasPendingTwoFactor":true`) {
		t.Fatalf("expected hasPendingTwoFactor:true after setup: %s", meAfterTOTP.Body.String())
	}
	f.call(200, "PATCH", "/api/users/me/password", created.AccessToken, `{"currentPassword":"valid-password-1","newPassword":"valid-password-2"}`)

	// 6. Push notification sent to other devices on login, skipping the newly logged-in device.
	subJSON := `{"endpoint":"https://push.example.test/sub/1","keys":{"p256dh":"key-p256dh","auth":"key-auth"}}`
	if _, err := pool.Exec(t.Context(), `UPDATE "devices" SET "pushPlatform" = 'web', "pushSubscription" = $1, "hasPushSubscription" = TRUE WHERE "userId" = $2`, subJSON, created.Props.ID); err != nil {
		t.Fatal(err)
	}
	f.call(200, "POST", "/api/users/log-in", "", `{"username":"alice","password":"valid-password-2","deviceName":"Laptop"}`)
	pushSpy.mu.Lock()
	deliveries := append([]parityPushDelivery(nil), pushSpy.deliveries...)
	pushSpy.mu.Unlock()
	if len(deliveries) != 1 {
		t.Fatalf("expected 1 push delivery to existing device, got %d", len(deliveries))
	}
	gotPush := deliveries[0]
	if gotPush.subscription.Endpoint != "https://push.example.test/sub/1" ||
		gotPush.payload.Title != "New Login" ||
		gotPush.payload.Options == nil ||
		gotPush.payload.Options.Body != "New login from Laptop." ||
		gotPush.payload.Options.Data["titleKey"] != "user.notification.newLogin" ||
		gotPush.payload.Options.Data["bodyKey"] != "user.notification.newLoginBody" {
		t.Fatalf("unexpected push payload: %+v", gotPush)
	}

	// 7. Passwordless non-OAuth user can change email without currentPassword.
	pwlessToken, pwlessID := f.signup("provisioned-pwless")
	if _, err := pool.Exec(t.Context(), `UPDATE "usersSecrets" SET "passwordHash" = NULL WHERE "id" = $1`, pwlessID); err != nil {
		t.Fatal(err)
	}
	pwlessResp := f.call(200, "PATCH", "/api/users/"+pwlessID, pwlessToken, `{"email":"pwless@example.test"}`)
	if !strings.Contains(pwlessResp.Body.String(), `"pwless@example.test"`) {
		t.Fatalf("passwordless non-OAuth email update failed: %s", pwlessResp.Body.String())
	}

	// 8. Dynamic email transport lookup + non-64-char password reset token acceptance.
	f.call(501, "POST", "/api/users/forgot-password", "", `{"email":"alice@example.test"}`)
	outbox := new(emailcapture.Provider)
	if err := bond.Replace[emails.Transport](f.runtime.Registry(), emails.Category, outbox); err != nil {
		t.Fatal(err)
	}
	f.call(200, "POST", "/api/users/forgot-password", "", `{"email":"alice@example.test"}`)
	if len(outbox.Messages()) != 1 {
		t.Fatalf("expected dynamically bonded email transport to receive 1 message, got %d", len(outbox.Messages()))
	}
	shortResetToken := "reset-uuid-token-12345"
	if _, err := pool.Exec(t.Context(), `UPDATE "usersSecrets" SET "passwordResetToken" = $1, "passwordResetTokenAt" = $2 WHERE "id" = $3`,
		resetDigest(shortResetToken), now.UTC().Format(time.RFC3339Nano), created.Props.ID); err != nil {
		t.Fatal(err)
	}
	f.call(200, "POST", "/api/users/reset-password", "", fmt.Sprintf(`{"token":%q,"password":"valid-password-3"}`, shortResetToken))

	// Re-seed another non-64-char token and log in with passwordResetToken.
	shortResetToken2 := "reset-uuid-token-67890"
	if _, err := pool.Exec(t.Context(), `UPDATE "usersSecrets" SET "passwordResetToken" = $1, "passwordResetTokenAt" = $2 WHERE "id" = $3`,
		resetDigest(shortResetToken2), now.UTC().Format(time.RFC3339Nano), created.Props.ID); err != nil {
		t.Fatal(err)
	}
	f.call(200, "POST", "/api/users/log-in", "", fmt.Sprintf(`{"username":"alice","passwordResetToken":%q}`, shortResetToken2))

	// 9. DELETE /api/users/me works, and unbonded TOTP returns user.error.twoFactorNotAvailable.
	delToken, delID := f.signup("delete-me-user")
	delResp := f.call(200, "DELETE", "/api/users/me", delToken, "")
	if !strings.Contains(delResp.Body.String(), delID) {
		t.Fatalf("DELETE /users/me did not return deleted user id: %s", delResp.Body.String())
	}

	// Verify unbonded TOTP returns 500 user.error.twoFactorNotAvailable.
	f.call(200, "PATCH", "/api/users/"+pwlessID+"/password", pwlessToken, `{"newPassword":"valid-password-9"}`)
	f.runtime.Registry().Remove(twofactor.Category)
	totpUnavailable := f.call(500, "POST", "/api/users/"+pwlessID+"/verify-two-factor", pwlessToken, `{"action":"setup"}`)
	if !strings.Contains(totpUnavailable.Body.String(), `"user.error.twoFactorNotAvailable"`) {
		t.Fatalf("expected user.error.twoFactorNotAvailable when unbonded, got: %s", totpUnavailable.Body.String())
	}

	// 10. Logout clears cookies even when AllowCookieSession is false.
	noCookiePool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "nocookie.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	allowCookies := false
	noCookieApp := newResourceFixture(t, Config{
		Database:           noCookiePool,
		Resources:          []Resource{ResourceUser, ResourceDevice},
		AllowCookieSession: &allowCookies,
	})
	t.Cleanup(func() { _ = noCookieApp.runtime.Close() })
	ncToken, _ := noCookieApp.signup("nocookie-user")
	logoutResp := noCookieApp.call(200, "POST", "/api/users/logout", ncToken, "")
	cleared := map[string]bool{}
	for _, c := range logoutResp.Result().Cookies() {
		if c.MaxAge < 0 {
			cleared[c.Name] = true
		}
	}
	if !cleared["token"] || !cleared["sessionId"] || !cleared["mol_auth"] {
		t.Fatalf("expected logout to clear auth cookies even when cookies are disabled, got: %v", cleared)
	}
}

type parityOAuthProvider struct{}

func (parityOAuthProvider) Authorize(params oauth.Authorization) (*url.URL, error) {
	return &url.URL{Scheme: "https", Host: "idp.example.test", Path: "/auth", RawQuery: url.Values{
		"state": {params.State},
	}.Encode()}, nil
}

func (parityOAuthProvider) Verify(_ context.Context, ex oauth.Exchange) (oauth.User, error) {
	switch ex.Code {
	case "reject":
		return oauth.User{}, oauth.ErrRejected
	case "upstream-error":
		return oauth.User{}, errors.New("upstream 502")
	case "new-user":
		return oauth.User{Subject: "sub-new", Username: "oauthnew@github", Name: "OAuth New", Email: "oauthnew@example.test", EmailVerified: true}, nil
	case "existing-user":
		return oauth.User{Subject: "sub-new", Username: "oauthnew@github", Name: "OAuth New", Email: "oauthnew@example.test", EmailVerified: true}, nil
	case "collide-email":
		return oauth.User{Subject: "sub-other", Username: "other@github", Email: "oauthnew@example.test", EmailVerified: false}, nil
	case "unverified-oauth-owner":
		return oauth.User{Subject: "sub-unverified", Username: "squat@github", Email: "claimable@example.test", EmailVerified: false}, nil
	case "verified-claimer":
		return oauth.User{Subject: "sub-claimer", Username: "realowner@github", Name: "Real Owner", Email: "claimable@example.test", EmailVerified: true}, nil
	case "collide-username":
		return oauth.User{Subject: "sub-ucollide", Username: "collide@github", Name: "Collider", Email: "collider@example.test", EmailVerified: true}, nil
	default:
		return oauth.User{}, oauth.ErrRejected
	}
}

func TestUserOAuthAnalyticsAndParity(t *testing.T) {
	now := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "oauth-parity.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	recorder := &parityAnalyticsRecorder{}
	f := newResourceFixture(t, Config{
		Database:       pool,
		Clock:          func() time.Time { return now },
		SecureCookies:  true,
		OAuthOrigin:    "https://app.example.test",
		OAuthProviders: map[string]oauth.Provider{"github": parityOAuthProvider{}},
		Analytics:      recorder,
	})
	t.Cleanup(func() { _ = f.runtime.Close() })

	// 1. Interpolated {{server}} in oauthServerNotConfigured.
	missingAuth := f.call(404, "GET", "/api/users/oauth/gitlab", "", "")
	if !strings.Contains(missingAuth.Body.String(), "gitlab") || strings.Contains(missingAuth.Body.String(), "{{server}}") {
		t.Fatalf("expected interpolated server name on GET /users/oauth/gitlab: %s", missingAuth.Body.String())
	}

	startFlow := func() (string, []*http.Cookie) {
		t.Helper()
		resp := f.call(302, "GET", "/api/users/oauth/github", "", "")
		loc, err := resp.Result().Location()
		if err != nil {
			t.Fatal(err)
		}
		return loc.Query().Get("state"), resp.Result().Cookies()
	}
	finishFlow := func(expected int, server, code, state string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
		t.Helper()
		body := fmt.Sprintf(`{"server":%q,"code":%q,"state":%q}`, server, code, state)
		req := httptest.NewRequest("POST", "https://app.example.test/api/users/log-in/oauth", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		for _, c := range cookies {
			req.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		f.runtime.ServeHTTP(rec, req)
		if rec.Code != expected {
			t.Fatalf("POST /api/users/log-in/oauth (%s/%s) returned %d, want %d: %s", server, code, rec.Code, expected, rec.Body.String())
		}
		return rec
	}

	// Unconfigured server on callback also interpolates {{server}} and clears both __Host- and plain cookies.
	state, cookies := startFlow()
	badServer := finishFlow(400, "bitbucket", "code", state, cookies...)
	if !strings.Contains(badServer.Body.String(), "bitbucket") || strings.Contains(badServer.Body.String(), "{{server}}") {
		t.Fatalf("expected interpolated server name on callback: %s", badServer.Body.String())
	}
	clearedNames := map[string]bool{}
	for _, c := range badServer.Result().Cookies() {
		if c.MaxAge < 0 {
			clearedNames[c.Name] = true
		}
	}
	for _, wantCookie := range []string{"__Host-oauth_state", "oauth_state", "__Host-oauth_verifier", "oauth_verifier", "__Host-oauth_redirect", "oauth_redirect"} {
		if !clearedNames[wantCookie] {
			t.Fatalf("expected OAuth callback to clear %s, got %v", wantCookie, clearedNames)
		}
	}

	// 2. Rejected verify -> 403 + user.login_failed{reason: oauth_verification_failed}.
	state, cookies = startFlow()
	finishFlow(403, "github", "reject", state, cookies...)

	// 3. Upstream error -> 500 user.error.oauthLoginFailed.
	state, cookies = startFlow()
	upstream := finishFlow(500, "github", "upstream-error", state, cookies...)
	if !strings.Contains(upstream.Body.String(), `"user.error.oauthLoginFailed"`) {
		t.Fatalf("expected user.error.oauthLoginFailed on upstream error, got: %s", upstream.Body.String())
	}

	// 4. New OAuth user -> user.signup + analytics.Identify, returning -> user.login.
	state, cookies = startFlow()
	newResp := finishFlow(200, "github", "new-user", state, cookies...)
	var newUser struct {
		Props struct {
			ID string `json:"id"`
		} `json:"props"`
	}
	if err := json.Unmarshal(newResp.Body.Bytes(), &newUser); err != nil {
		t.Fatal(err)
	}
	state, cookies = startFlow()
	finishFlow(200, "github", "existing-user", state, cookies...)

	// 5. Email collision -> 409 + user.login_failed{reason: oauth_email_collision}.
	state, cookies = startFlow()
	finishFlow(409, "github", "collide-email", state, cookies...)

	// 6. Claiming an unverified OAuth account (even with non-null prior oauthServer!) emits user.oauth_linked + user.login.
	state, cookies = startFlow()
	unvResp := finishFlow(200, "github", "unverified-oauth-owner", state, cookies...)
	var unvUser struct {
		Props struct {
			ID string `json:"id"`
		} `json:"props"`
	}
	if err := json.Unmarshal(unvResp.Body.Bytes(), &unvUser); err != nil {
		t.Fatal(err)
	}
	state, cookies = startFlow()
	claimResp := finishFlow(200, "github", "verified-claimer", state, cookies...)
	var claimedUser struct {
		Props struct {
			ID            string `json:"id"`
			EmailVerified bool   `json:"emailVerified"`
		} `json:"props"`
	}
	if err := json.Unmarshal(claimResp.Body.Bytes(), &claimedUser); err != nil {
		t.Fatal(err)
	}
	if claimedUser.Props.ID != unvUser.Props.ID || !claimedUser.Props.EmailVerified {
		t.Fatalf("verified OAuth owner did not claim unverified OAuth account: got %+v, want %s", claimedUser.Props, unvUser.Props.ID)
	}

	// 7. Username collision attempt > 10 uses id[:8] + strconv.Itoa(attempt) ("11", not "12").
	seedUser := func(uname string) {
		t.Helper()
		if _, err := f.runtime.Accounts().CreateAccount(t.Context(), nil, userresource.CreateAccountInput{
			Username: &uname, Password: "go-fixture-passphrase",
		}); err != nil {
			t.Fatalf("seed user %s: %v", uname, err)
		}
	}
	seedUser("collide")
	for i := 2; i <= 11; i++ {
		seedUser(fmt.Sprintf("collide%d", i))
	}
	state, cookies = startFlow()
	colResp := finishFlow(200, "github", "collide-username", state, cookies...)
	var colUser struct {
		Props struct {
			ID       string `json:"id"`
			Username string `json:"username"`
		} `json:"props"`
	}
	if err := json.Unmarshal(colResp.Body.Bytes(), &colUser); err != nil {
		t.Fatal(err)
	}
	wantSuffix := colUser.Props.ID[:8] + "11"
	if colUser.Props.Username != "collide"+wantSuffix {
		t.Fatalf("expected attempt 11 username collide%s, got %q", wantSuffix, colUser.Props.Username)
	}

	// Drain analytics and assert every OAuth analytics event fired.
	if err := f.runtime.Close(); err != nil {
		t.Fatal(err)
	}
	if !recorder.hasEvent("user.login_failed", func(e analytics.Event) bool {
		return e.Properties["reason"] == "oauth_verification_failed" && e.Properties["provider"] == "github"
	}) {
		t.Error("missing user.login_failed for oauth_verification_failed")
	}
	if !recorder.hasEvent("user.login_failed", func(e analytics.Event) bool {
		return e.Properties["reason"] == "oauth_email_collision" && e.Properties["provider"] == "github"
	}) {
		t.Error("missing user.login_failed for oauth_email_collision")
	}
	if !recorder.hasEvent("user.signup", func(e analytics.Event) bool {
		return e.UserID == newUser.Props.ID && e.Properties["method"] == "oauth" && e.Properties["provider"] == "github"
	}) {
		t.Error("missing user.signup for new OAuth user")
	}
	if !recorder.hasIdentify(newUser.Props.ID, "oauthnew@example.test", "OAuth New") {
		t.Error("missing analytics.Identify for new OAuth user")
	}
	if !recorder.hasEvent("user.oauth_linked", func(e analytics.Event) bool {
		return e.UserID == unvUser.Props.ID && e.Properties["provider"] == "github" && e.Properties["reason"] == "verified_email_claimed_unverified_account"
	}) {
		t.Error("missing user.oauth_linked for claimed account")
	}
	if !recorder.hasEvent("user.login", func(e analytics.Event) bool {
		return e.UserID == newUser.Props.ID && e.Properties["method"] == "oauth" && e.Properties["provider"] == "github"
	}) {
		t.Error("missing user.login for returning OAuth user")
	}

	// 8. MountPortableAccountRoutes wires APP_NAME, EMAIL_FROM, SITE_ORIGIN and billing-portal fallback.
	pPool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "portable-wiring.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pPool.Close() })
	reg, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{
		Env: map[string]string{
			"JWT_HMAC_SECRET": strings.Repeat("k", 40),
			"APP_NAME":        "Acme Portable",
			"EMAIL_FROM":      "support@acme.example.test",
			"SITE_ORIGIN":     "https://acme.example.test",
		},
		Pool:  pPool,
		Store: pPool.(database.Stores).DataStore(),
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	pApp, err := MountPortableAccountRoutes(t.Context(), router, reg, Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pApp.Close() })

	// Sign up and trigger forgot-password to verify APP_NAME, EMAIL_FROM, and SITE_ORIGIN link.
	suReq := httptest.NewRequest("POST", "/users", strings.NewReader(`{"username":"portable1","email":"p1@example.test","password":"valid-password-1"}`))
	suReq.Header.Set("Content-Type", "application/json")
	suRec := httptest.NewRecorder()
	router.ServeHTTP(suRec, suReq)
	if suRec.Code != 201 {
		t.Fatalf("portable signup failed: %d %s", suRec.Code, suRec.Body.String())
	}
	var suBody struct {
		AccessToken string `json:"accessToken"`
		Props       struct {
			ID string `json:"id"`
		} `json:"props"`
	}
	_ = json.Unmarshal(suRec.Body.Bytes(), &suBody)

	fpReq := httptest.NewRequest("POST", "/users/forgot-password", strings.NewReader(`{"email":"p1@example.test"}`))
	fpReq.Header.Set("Content-Type", "application/json")
	fpRec := httptest.NewRecorder()
	router.ServeHTTP(fpRec, fpReq)
	if fpRec.Code != 200 {
		t.Fatalf("portable forgot-password failed: %d %s", fpRec.Code, fpRec.Body.String())
	}
	capturedMail, _ := bond.Get[*emailcapture.Provider](reg, emails.Category)
	msgs := capturedMail.Messages()
	if len(msgs) != 1 || msgs[0].From.Address != "support@acme.example.test" ||
		!strings.Contains(msgs[0].Subject, "Acme Portable") ||
		!strings.Contains(msgs[0].Text, "https://acme.example.test/reset-password?") {
		t.Fatalf("portable forgot-password email missing configured metadata: %+v", msgs)
	}

	// Portable fallback billing-portal returns 500 user.payment.portalFailed with interpolated {{provider}}.
	bpReq := httptest.NewRequest("POST", "/users/"+suBody.Props.ID+"/billing-portal/stripe", nil)
	bpReq.Header.Set("Authorization", "Bearer "+suBody.AccessToken)
	bpRec := httptest.NewRecorder()
	router.ServeHTTP(bpRec, bpReq)
	if bpRec.Code != 500 || !strings.Contains(bpRec.Body.String(), `"user.payment.portalFailed"`) ||
		!strings.Contains(bpRec.Body.String(), "stripe") || strings.Contains(bpRec.Body.String(), "{{provider}}") {
		t.Fatalf("portable billing-portal fallback mismatch: %d %s", bpRec.Code, bpRec.Body.String())
	}
}

type parityStoreProvider struct {
	mu      sync.Mutex
	cancels int
}

func (*parityStoreProvider) VerificationFlow() payments.VerificationFlow {
	return payments.StoreReceipt
}
func (*parityStoreProvider) VerifyPayment(_ context.Context, p payments.Proof) (payments.Verified, error) {
	if p.Receipt != "store-rcpt-1" {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	return payments.Verified{TransactionID: "store-txn-1", ProductID: p.ProductID}, nil
}
func (p *parityStoreProvider) CancelSubscription(_ context.Context, subID string) (payments.Subscription, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cancels++
	return payments.Subscription{ID: subID, Status: payments.Canceled}, nil
}
func (*parityStoreProvider) VerifyNotification(_ context.Context, _ http.Header, raw []byte, now time.Time) (payments.Notification, error) {
	var body struct {
		ID            string `json:"id"`
		TransactionID string `json:"transactionId"`
		ProductID     string `json:"productId"`
		Revoked       bool   `json:"revoked"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	return payments.Notification{
		ID:            body.ID,
		TransactionID: body.TransactionID,
		ProductID:     body.ProductID,
		OccurredAt:    now,
		AutoRenews:    !body.Revoked,
		Status:        payments.Active,
		Revoked:       body.Revoked,
	}, nil
}

type emptyPortalProvider struct{}

func (emptyPortalProvider) VerificationFlow() payments.VerificationFlow {
	return payments.HostedSubscription
}
func (emptyPortalProvider) VerifyPayment(_ context.Context, proof payments.Proof) (payments.Verified, error) {
	return payments.Verified{TransactionID: "ep-txn", CustomerID: "cus_ep", BuyerRef: proof.BuyerRef, ProductID: "prod_ep", ViaCheckout: true}, nil
}
func (emptyPortalProvider) Portal(context.Context, string, string) (payments.HostedSession, error) {
	return payments.HostedSession{ID: "bps_empty", URL: ""}, nil
}

func TestUserBillingAndWebhookParity(t *testing.T) {
	now := time.Date(2026, 12, 10, 16, 0, 0, 0, time.UTC)
	expires := now.Add(30 * 24 * time.Hour)
	var mu sync.Mutex
	var userID string
	var subUpdates int
	var checkouts int
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		var doc map[string]any
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/checkout/sessions":
			checkouts++
			// Return a loopback HTTP URL to verify safeBillingURL accepts loopback dev URLs.
			doc = map[string]any{"id": "cs_starter", "url": server.URL + "/checkout-dev"}
		case "GET /v1/checkout/sessions/cs_starter":
			doc = map[string]any{"id": "cs_starter", "status": "complete", "mode": "subscription", "payment_status": "paid",
				"client_reference_id": userID, "customer": "cus_live_1", "subscription": "sub_live_1"}
		case "GET /v1/subscriptions/sub_live_1":
			doc = map[string]any{
				"id": "sub_live_1", "customer": "cus_live_1", "status": "active", "cancel_at_period_end": false,
				"items": map[string]any{
					"data": []any{map[string]any{
						"id":                 "si_live_1",
						"current_period_end": expires.Unix(),
						"price":              map[string]any{"id": "price_starter", "product": "prod_starter"},
					}},
				},
			}
		case "POST /v1/subscriptions/sub_live_1":
			subUpdates++
			doc = map[string]any{
				"id": "sub_live_1", "customer": "cus_live_1", "status": "active", "cancel_at_period_end": false,
				"items": map[string]any{
					"data": []any{map[string]any{
						"id":                 "si_live_1",
						"current_period_end": expires.Unix(),
						"price":              map[string]any{"id": "price_pro", "product": "prod_pro"},
					}},
				},
			}
		case "POST /v1/billing_portal/sessions":
			doc = map[string]any{"id": "bps_live_1", "url": server.URL + "/portal-dev"}
		default:
			w.WriteHeader(404)
			doc = map[string]any{"error": "missing stub route"}
		}
		_ = json.NewEncoder(w).Encode(doc)
	}))
	t.Cleanup(server.Close)

	const webhookKey = "whsec-parity-test-key"
	const sharedSecret = "notif-edge-secret-test"
	stripeProvider, err := stripe.New(stripe.Config{BaseURL: server.URL, APIKey: "sk-parity-test", WebhookSecret: webhookKey})
	if err != nil {
		t.Fatal(err)
	}
	storeProvider := &parityStoreProvider{}
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "billing-parity.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	recorder := &parityAnalyticsRecorder{}
	f := newResourceFixture(t, Config{
		Database:                  pool,
		Clock:                     func() time.Time { return now },
		Resources:                 []Resource{ResourceUser, ResourceDevice, ResourcePayment},
		Analytics:                 recorder,
		PaymentNotificationSecret: sharedSecret,
		BillingRedirects:          payments.RedirectConfig{AppOrigin: "https://app.example.test", BillingReturn: "/billing"},
		BillingProviders: map[string]payments.Verifier{
			"stripe":       stripeProvider,
			"go-store":     storeProvider,
			"empty-portal": emptyPortalProvider{},
		},
		BillingPlans: []payments.Plan{
			{Key: "go-starter", Platform: "stripe", ProductID: "prod_starter", PriceIDs: []string{"price_starter"}},
			{Key: "go-pro", Platform: "stripe", ProductID: "prod_pro", PriceIDs: []string{"price_pro"}},
			{Key: "go-native", Platform: "go-store", ProductID: "prod_native"},
			{Key: "go-ep", Platform: "empty-portal", ProductID: "prod_ep"},
		},
	})
	t.Cleanup(func() { _ = f.runtime.Close() })

	token, id := f.signup("billing-parity-user")
	mu.Lock()
	userID = id
	mu.Unlock()
	base := "/api/users/" + id

	// 1. Start on go-store native plan, then switch to Stripe -> cross-platform cancellation runs.
	f.call(200, "POST", base+"/verify-payment/go-store", token, `{"planKey":"go-native","receipt":"store-rcpt-1"}`)
	checkout := f.call(201, "PATCH", base+"/plan", token, `{"planKey":"go-starter"}`)
	if !strings.Contains(checkout.Body.String(), server.URL+"/checkout-dev") {
		t.Fatalf("expected loopback checkout URL to be accepted: %s", checkout.Body.String())
	}
	storeProvider.mu.Lock()
	storeCancels := storeProvider.cancels
	storeProvider.mu.Unlock()
	if storeCancels != 1 {
		t.Fatalf("expected cross-platform switch to cancel go-store subscription once, got %d", storeCancels)
	}

	// 2. Verify Stripe checkout, then upgrade starter -> pro IN-PLACE via SubscriptionChangeProvider.
	f.call(200, "GET", base+"/verify-payment/stripe?sessionId=cs_starter", token, "")
	upgrade := f.call(200, "PATCH", base+"/plan", token, `{"planKey":"go-pro"}`)
	if !strings.Contains(upgrade.Body.String(), `"planKey":"go-pro"`) {
		t.Fatalf("expected in-place Stripe upgrade to return 200 props with go-pro: %s", upgrade.Body.String())
	}
	mu.Lock()
	gotSubUpdates, gotCheckouts := subUpdates, checkouts
	mu.Unlock()
	if gotSubUpdates != 1 || gotCheckouts != 1 {
		t.Fatalf("expected 1 in-place subscription update and 1 initial checkout, got updates=%d checkouts=%d", gotSubUpdates, gotCheckouts)
	}

	// 3. billing-portal status codes, interpolation, and chunked empty body.
	unbondedPortal := f.call(500, "POST", base+"/billing-portal/unknown-rail", token, "")
	if !strings.Contains(unbondedPortal.Body.String(), `"user.payment.portalFailed"`) ||
		!strings.Contains(unbondedPortal.Body.String(), "unknown-rail") ||
		strings.Contains(unbondedPortal.Body.String(), "{{provider}}") {
		t.Fatalf("unbonded billing portal mismatch: %s", unbondedPortal.Body.String())
	}
	unsupportedPortal := f.call(400, "POST", base+"/billing-portal/go-store", token, "")
	if !strings.Contains(unsupportedPortal.Body.String(), `"user.payment.portalNotSupported"`) ||
		!strings.Contains(unsupportedPortal.Body.String(), "go-store") ||
		strings.Contains(unsupportedPortal.Body.String(), "{{provider}}") {
		t.Fatalf("unsupported billing portal mismatch: %s", unsupportedPortal.Body.String())
	}
	// Empty URL from PortalProvider -> 404 user.payment.noBillingAccount.
	f.call(200, "POST", base+"/verify-payment/empty-portal", token, `{"subscriptionId":"ep-sub"}`)
	emptyPortalResp := f.call(404, "POST", base+"/billing-portal/empty-portal", token, "")
	if !strings.Contains(emptyPortalResp.Body.String(), `"user.payment.noBillingAccount"`) ||
		!strings.Contains(emptyPortalResp.Body.String(), "empty-portal") {
		t.Fatalf("empty portal URL did not return 404 noBillingAccount: %s", emptyPortalResp.Body.String())
	}
	// Chunked empty body (ContentLength == -1, 0 bytes) succeeds on billing-portal!
	chunkedReq := httptest.NewRequest("POST", base+"/billing-portal/stripe", io.NopCloser(strings.NewReader("")))
	chunkedReq.ContentLength = -1
	chunkedReq.Header.Set("Authorization", "Bearer "+token)
	chunkedRec := httptest.NewRecorder()
	f.runtime.ServeHTTP(chunkedRec, chunkedReq)
	if chunkedRec.Code != 200 || !strings.Contains(chunkedRec.Body.String(), server.URL+"/portal-dev") {
		t.Fatalf("chunked empty body billing-portal failed: %d %s", chunkedRec.Code, chunkedRec.Body.String())
	}

	// 4. PAYMENT_NOTIFICATION_SECRET edge guard for store-receipt provider (header & query param).
	postStoreNotif := func(expected int, query, headerSecret, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/users/payment-notification/go-store"+query, strings.NewReader(body))
		if headerSecret != "" {
			req.Header.Set("X-Payment-Notification-Secret", headerSecret)
		}
		rec := httptest.NewRecorder()
		f.runtime.ServeHTTP(rec, req)
		if rec.Code != expected {
			t.Fatalf("store notification returned %d, want %d: %s", rec.Code, expected, rec.Body.String())
		}
		return rec
	}
	storePayload := `{"id":"evt-store-1","transactionId":"store-txn-1","productId":"prod_native","revoked":false}`
	unauth := postStoreNotif(401, "", "", storePayload)
	if !strings.Contains(unauth.Body.String(), `"user.error.webhookUnauthorized"`) {
		t.Fatalf("expected webhookUnauthorized, got: %s", unauth.Body.String())
	}
	postStoreNotif(401, "", "wrong-secret", storePayload)
	// Switch user back to go-native so notification applies with ExpiresAt == nil.
	f.call(200, "POST", base+"/verify-payment/go-store", token, `{"planKey":"go-native","receipt":"store-rcpt-1"}`)
	postStoreNotif(200, "", sharedSecret, storePayload)
	postStoreNotif(200, "?secret="+url.QueryEscape(sharedSecret), "", `{"id":"evt-store-2","transactionId":"store-txn-1","productId":"prod_native","revoked":true}`)

	// 5. Stripe webhook: cursor not poisoned by skipped past_due + FindByCustomerData fallback on new subscription id!
	// Restore user to stripe plan first.
	f.call(200, "POST", base+"/verify-payment/stripe", token, `{"subscriptionId":"sub_live_1"}`)
	signStripe := func(body string) string {
		mac := hmac.New(sha256.New, []byte(webhookKey))
		_, _ = fmt.Fprintf(mac, "%d.%s", now.Unix(), body)
		return fmt.Sprintf("t=%d,v1=%x", now.Unix(), mac.Sum(nil))
	}
	postStripe := func(eventID, subID, status string, occurred, end time.Time, priceID, prodID string) {
		t.Helper()
		body := fmt.Sprintf(`{"id":%q,"type":"customer.subscription.updated","created":%d,"data":{"object":{"id":%q,"customer":"cus_live_1","status":%q,"items":{"data":[{"current_period_end":%d,"price":{"id":%q,"product":%q}}]}}}}`,
			eventID, occurred.Unix(), subID, status, end.Unix(), priceID, prodID)
		req := httptest.NewRequest("POST", "/api/users/payment-notification/stripe", strings.NewReader(body))
		req.Header.Set("Stripe-Signature", signStripe(body))
		rec := httptest.NewRecorder()
		f.runtime.ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("stripe webhook %s returned %d: %s", eventID, rec.Code, rec.Body.String())
		}
	}
	extended := expires.Add(60 * 24 * time.Hour)
	sameTime := now.Add(-time.Minute)
	// Skipped past_due at sameTime must NOT poison cursor for active event at sameTime!
	postStripe("evt_past_due_same_ts", "sub_live_1", "past_due", sameTime, extended, "price_pro", "prod_pro")
	postStripe("evt_active_same_ts", "sub_live_1", "active", sameTime, extended, "price_pro", "prod_pro")
	afterActive := f.call(200, "GET", base, token, "")
	if !strings.Contains(afterActive.Body.String(), `"planKey":"go-pro"`) {
		t.Fatalf("active event at same timestamp as skipped past_due did not apply: %s", afterActive.Body.String())
	}

	// New subscription ID for same cus_live_1 resolved via FindByCustomerData fallback!
	postStripe("evt_new_sub_via_customer", "sub_portal_replacement", "active", now, extended.Add(24*time.Hour), "price_starter", "prod_starter")
	afterCustomerFallback := f.call(200, "GET", base, token, "")
	if !strings.Contains(afterCustomerFallback.Body.String(), `"planKey":"go-starter"`) {
		t.Fatalf("FindByCustomerData webhook fallback did not update plan to go-starter: %s", afterCustomerFallback.Body.String())
	}

	// 6. Entitlement loader ignores malformed planExpiresAt instead of failing.
	if _, err := pool.Exec(t.Context(), `UPDATE "users" SET "planExpiresAt" = 'not-a-timestamp' WHERE "id" = $1`, id); err != nil {
		t.Fatal(err)
	}
	planCache, err := bond.Require[*entitlements.PlanCache](f.runtime.Registry(), entitlements.PlanCacheCategory)
	if err != nil {
		t.Fatal(err)
	}
	planCache.Invalidate(id)
	entitled, err := planCache.Resolve(t.Context(), id)
	if err != nil || entitled.PlanKey != "go-starter" {
		t.Fatalf("entitlement loader failed on malformed planExpiresAt: state=%+v err=%v", entitled, err)
	}

	// 7. Plain CancellationProvider fallback in billingRouteProvider cancels via CancelSubscription.
	plainCancelPool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "plain-cancel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	plainStore := &parityStoreProvider{}
	plainFixture := newResourceFixture(t, Config{
		Database:         plainCancelPool,
		Resources:        []Resource{ResourceUser, ResourcePayment},
		BillingProviders: map[string]payments.Verifier{"go-store": plainStore},
		BillingPlans:     []payments.Plan{{Key: "go-native", Platform: "go-store", ProductID: "prod_native"}},
	})
	t.Cleanup(func() { _ = plainFixture.runtime.Close() })
	pTok, pUID := plainFixture.signup("plain-cancel-user")
	plainFixture.call(200, "POST", "/api/users/"+pUID+"/verify-payment/go-store", pTok, `{"planKey":"go-native","receipt":"store-rcpt-1"}`)
	billingLedgerSvc, err := bond.Require[payments.RecordService](plainFixture.runtime.Registry(), payments.RecordCategory)
	if err != nil {
		t.Fatal(err)
	}
	br := (handlers{billing: &userBilling{ledger: billingLedgerSvc.(*billingLedger)}}).billingRouteProvider("go-store", plainStore)
	if br == nil || br.CancelSubscription == nil {
		t.Fatal("billingRouteProvider did not wire plain CancellationProvider")
	}
	if canceled, err := br.CancelSubscription(t.Context(), pUID); err != nil || !canceled {
		t.Fatalf("plain CancellationProvider cancel failed: canceled=%v err=%v", canceled, err)
	}

	// 8. Drain analytics and assert billing + webhook analytics events.
	if err := f.runtime.Close(); err != nil {
		t.Fatal(err)
	}
	for _, wantEvent := range []string{
		"user.plan_checkout_created",
		"user.plan_updated",
		"payment.verified",
		"payment.portal_opened",
		"payment.notification_received",
		"payment.subscription_renewed",
		"payment.subscription_canceled",
	} {
		if !recorder.hasEvent(wantEvent, nil) {
			t.Errorf("expected analytics event %q to be recorded", wantEvent)
		}
	}
}
