package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	postgresql "github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	deviceresource "github.com/molecule-dev/molecule/go/resources/device"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

func TestSQLiteUserProfilesHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-user-profiles.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite")
	}
	userProfilesHTTP(t, pool)
}

func TestPostgreSQLUserProfilesHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL")
	}
	userProfilesHTTP(t, pool)
}

func TestSQLiteUserAuthorizationScheme(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-user-auth-scheme.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite")
	}
	t.Setenv("AUTH_SCHEME", "Token")
	allowCookies := true
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, AuthScheme: " Molecule-Go ", AllowCookieSession: &allowCookies})
	response := fixture.call(201, "POST", "/api/users", "", `{"username":"go-auth-scheme","password":"go-fixture-passphrase"}`)
	value, exists := strings.CutPrefix(response.Header().Get("Authorization"), "Molecule-Go ")
	if !exists || value == "" {
		t.Fatal("the configured scheme was not advertised during sign-up")
	}
	var verified userresource.AuthenticatedUser
	protected := fixture.runtime.RequireAccount(func(w http.ResponseWriter, _ *http.Request, viewer userresource.AuthenticatedUser) {
		verified = viewer
		w.WriteHeader(http.StatusNoContent)
	})
	for _, scheme := range []string{"Molecule-Go", "bearer", "TOKEN"} {
		request := httptest.NewRequest(http.MethodGet, "/go-private", nil)
		request.Header.Set("Authorization", scheme+" "+value)
		writer := httptest.NewRecorder()
		protected.ServeHTTP(writer, request)
		if writer.Code != http.StatusNoContent || !isID(verified.UserID) || !isID(verified.DeviceID) || verified.Source != "header" {
			t.Fatal("a supported Authorization scheme was not accepted")
		}
	}
	request := httptest.NewRequest(http.MethodGet, "/go-private", nil)
	request.Header.Set("Authorization", "go-unknown "+value)
	writer := httptest.NewRecorder()
	protected.ServeHTTP(writer, request)
	if writer.Code != http.StatusUnauthorized {
		t.Fatal("an unsupported Authorization scheme was accepted")
	}
	request = httptest.NewRequest(http.MethodGet, "/go-private", nil)
	for _, cookie := range response.Result().Cookies() {
		request.AddCookie(cookie)
	}
	writer = httptest.NewRecorder()
	protected.ServeHTTP(writer, request)
	if writer.Code != http.StatusNoContent || verified.Source != "cookie" {
		t.Fatal("the authorized cookie lost its session source")
	}
	if scheme, valid := userresource.NormalizeAuthScheme("Token\r\nInjected"); valid || scheme != userresource.DefaultAuthScheme {
		t.Fatal("an unsafe Authorization scheme did not fall back to Bearer")
	}
	tokenOnlyPool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-user-token-only.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated token-only SQLite")
	}
	tokenOnly := newResourceFixture(t, Config{Database: tokenOnlyPool, Resources: []Resource{ResourceUser}})
	response = tokenOnly.call(201, "POST", "/api/users", "", `{"username":"go-token-only","password":"go-fixture-passphrase"}`)
	if !strings.HasPrefix(response.Header().Get("Authorization"), "Token ") || len(response.Result().Cookies()) != 0 {
		t.Fatal("custom environment scheme did not default to a token-only session")
	}
}

func TestSessionRefreshPolicy(t *testing.T) {
	t.Run("sqlite", func(t *testing.T) {
		pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-session-refresh.sqlite"))
		if err != nil {
			t.Fatal("could not open isolated SQLite")
		}
		verifySessionRefreshPolicy(t, pool)
	})
	t.Run("postgresql", func(t *testing.T) {
		pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
		if err != nil {
			t.Fatal("could not open isolated PostgreSQL")
		}
		verifySessionRefreshPolicy(t, pool)
	})
}

func verifySessionRefreshPolicy(t *testing.T, pool database.Pool) {
	t.Helper()
	now := time.Date(2026, 8, 8, 12, 30, 0, 0, time.UTC)
	issuedAt := now
	var sessions []userresource.SessionRefreshState
	fixture := newResourceFixture(t, Config{Database: pool, AuthScheme: "Bearer", Clock: func() time.Time { return now },
		SessionRefreshAfter: 10 * time.Minute, Resources: []Resource{ResourceUser, ResourceDevice},
		ShouldRefreshSession: func(session userresource.SessionRefreshState, request *http.Request) bool {
			sessions = append(sessions, session)
			switch request.Header.Get("X-Go-Fixture-Refresh") {
			case "go-refused":
				return false
			case "go-failure":
				panic("go-fixture refresh policy failure")
			default:
				return true
			}
		}})
	signup := fixture.call(201, "POST", "/api/users", "", `{"username":"go-session-refresh","password":"go-fixture-passphrase"}`)
	call := func(policy string, refreshed bool) {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, "/api/users/me", nil)
		request.Header.Set("X-Go-Fixture-Refresh", policy)
		for _, cookie := range signup.Result().Cookies() {
			request.AddCookie(cookie)
		}
		reply := httptest.NewRecorder()
		fixture.runtime.ServeHTTP(reply, request)
		var result struct{ AccessToken string }
		if reply.Code != http.StatusOK || json.Unmarshal(reply.Body.Bytes(), &result) != nil || result.AccessToken != "" {
			t.Fatal("the refresh policy invalidated or exposed the cookie session")
		}
		if (reply.Header().Get("Authorization") != "") != refreshed || (len(reply.Result().Cookies()) != 0) != refreshed {
			t.Fatal("the session cookies or authorization header were reissued unexpectedly")
		}
	}
	now = now.Add(10 * time.Minute)
	call("go-accepted", false)
	if len(sessions) != 0 {
		t.Fatal("the session was eligible before it passed the refresh age")
	}
	now = now.Add(time.Second)
	call("go-refused", false)
	call("go-failure", false)
	if len(sessions) != 2 {
		t.Fatal("the policy was not called for both eligible sessions")
	}
	seen := sessions[0]
	if !isID(seen.UserID) || !isID(seen.DeviceID) || seen.Source != userresource.SessionCookie ||
		!seen.IssuedAt.Equal(issuedAt) || !seen.ExpiresAt.Equal(issuedAt.Add(sessionLifetime)) {
		t.Fatal("the policy did not receive the verified session's public metadata")
	}
	store := pool.(database.Stores).DataStore()
	assertLastSeen := func(want time.Time) {
		t.Helper()
		record, err := store.FindByID(t.Context(), "devices", seen.DeviceID)
		actual, parseErr := time.Parse(time.RFC3339Nano, resourcewire.Time(record["updatedAt"]))
		if err != nil || parseErr != nil || !actual.Equal(want) {
			t.Fatal("last seen did not reflect the device's last successful refresh")
		}
	}
	assertLastSeen(issuedAt)
	call("go-accepted", true)
	assertLastSeen(now)
}

func userProfilesHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	t.Setenv("MOLECULE_ACTIVITY_URL", "")
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}})
	typedAccountContract(t, fixture)
	token, userID := fixture.signup("go-profile-user")
	path := "/api/users/" + userID
	dataStore, found := bond.Get[database.TransactionalDataStore](fixture.runtime.Registry(), database.StoreCategory)
	if !found {
		t.Fatal("application data store was not configured")
	}
	assertError := func(raw []byte, want string) {
		t.Helper()
		var body struct {
			ErrorKey string `json:"errorKey"`
		}
		if json.Unmarshal(raw, &body) != nil || body.ErrorKey != want {
			t.Fatalf("profile refusal did not report %s", want)
		}
	}
	for _, tc := range []struct{ body, key string }{
		{`{"twoFactorEnabled":true}`, "user.error.noUpdatableFields"},
		{`{"username":"   "}`, "user.error.usernameCannotBeEmpty"},
		{`{"oauthData":null}`, "user.error.oauthDataInvalid"},
		{`{"avatar":"` + strings.Repeat("x", userresource.MaxAvatarLength+1) + `"}`, "user.error.avatarTooLarge"},
		{`{"bio":"` + strings.Repeat("😀", userresource.MaxBioLength/2+1) + `"}`, "user.error.bioTooLong"},
		{`{"email":"go-profile@example.invalid"}`, "user.error.currentPasswordRequired"},
	} {
		assertError(fixture.call(400, "PATCH", path, token, tc.body).Body.Bytes(), tc.key)
	}
	assertError(fixture.call(403, "PATCH", path, token, `{"email":"go-profile@example.invalid","currentPassword":"go-wrong"}`).Body.Bytes(), "user.error.currentPasswordIncorrect")
	if _, err := pool.Exec(t.Context(), `UPDATE "usersSecrets" SET "passwordResetToken" = $1 WHERE "id" = $2`, "go-fixture-reset", userID); err != nil {
		t.Fatal("could not seed the isolated reset token")
	}
	fixture.call(200, "PATCH", path, token, `{"name":"Go Profile","email":"GO-PROFILE@EXAMPLE.INVALID","avatar":"https://example.invalid/go-avatar.png","bio":"Go profile","oauthData":{"go":"fixture"},"currentPassword":"go-fixture-passphrase","emailVerified":true,"twoFactorEnabled":true}`)
	row, err := dataStore.FindByID(t.Context(), "users", userID)
	if err != nil || row["email"] != "go-profile@example.invalid" || row["emailVerified"] != false || row["twoFactorEnabled"] != false || row["oauthData"] == nil {
		t.Fatal("profile update lost normalization or trusted server-owned state")
	}
	secret, err := dataStore.FindByID(t.Context(), "usersSecrets", userID)
	if err != nil || secret["passwordResetToken"] != nil {
		t.Fatal("changing the email did not revoke the preceding password reset token")
	}
	const forgot = "/api/users/forgot-password"
	assertError(fixture.call(400, "POST", forgot, "", `{}`).Body.Bytes(), "user.error.emailRequired")
	known := fixture.call(501, "POST", forgot, "", `{"email":"GO-PROFILE@EXAMPLE.INVALID"}`)
	unknown := fixture.call(501, "POST", forgot, "", `{"email":"go-unknown@example.invalid"}`)
	assertError(known.Body.Bytes(), "user.error.passwordResetUnavailable")
	if known.Body.String() != unknown.Body.String() {
		t.Fatal("the missing email transport response disclosed account existence")
	}
	if secret, err := dataStore.FindByID(t.Context(), "usersSecrets", userID); err != nil || secret["passwordResetToken"] != nil {
		t.Fatal("the unavailable email transport created a reset token")
	}
	assertError(fixture.call(401, "POST", "/api/users/reset-password", "",
		`{"token":"`+strings.Repeat("0", 64)+`","password":"go-fixture-new-passphrase"}`).Body.Bytes(), "user.error.invalidToken")
	oldSession, resetUser := fixture.signup("go-reset-without-transport")
	resetToken := strings.Repeat("a", 64)
	if _, err := pool.Exec(t.Context(), `UPDATE "usersSecrets" SET "passwordResetToken"=$1, "passwordResetTokenAt"=$2 WHERE "id"=$3`,
		resetDigest(resetToken), time.Now().UTC(), resetUser); err != nil {
		t.Fatal("could not seed a previously issued reset token")
	}
	body := `{"token":"` + resetToken + `","password":"go-fixture-new-passphrase"}`
	fixture.call(200, "POST", "/api/users/reset-password", "", body)
	assertError(fixture.call(401, "POST", "/api/users/reset-password", "", body).Body.Bytes(), "user.error.invalidToken")
	fixture.call(401, "GET", "/api/users/me", oldSession, "")
	if profiles, err := userresource.GetPublicProfiles(t.Context(), nil, nil, ""); err != nil || len(profiles) != 0 {
		t.Fatal("empty profile lookup attempted storage access")
	}
	profiles, err := userresource.GetPublicProfiles(t.Context(), dataStore, []string{userID, userID, randomID()}, "")
	owner := profiles[userID]
	if err != nil || len(profiles) != 1 || owner == nil || owner.Name == nil || *owner.Name != "Go Profile" || owner.Bio == nil || *owner.Bio != "Go profile" {
		t.Fatal("public projection lost its fields, duplicates, or missing-user behavior")
	}
	payload, err := json.Marshal(owner)
	if err != nil || strings.Contains(string(payload), "email") || strings.Contains(string(payload), "password") || strings.Contains(string(payload), "oauth") {
		t.Fatal("public profile exposed private account data")
	}
	assertError(fixture.call(400, "PATCH", path, token, `{"email":null}`).Body.Bytes(), "user.error.currentPasswordRequired")
	fixture.call(200, "PATCH", path, token, `{"email":null,"avatar":"","bio":null,"currentPassword":"go-fixture-passphrase"}`)
	profiles, err = userresource.GetPublicProfiles(t.Context(), dataStore, []string{userID}, "users")
	owner = profiles[userID]
	if err != nil || owner == nil || owner.Avatar != nil || owner.Bio != nil {
		t.Fatal("public profile served stale data after clearing text and avatar")
	}
	row, err = dataStore.FindByID(t.Context(), "users", userID)
	if err != nil || row["email"] != nil {
		t.Fatal("explicit email removal did not persist")
	}
	oauthToken, oauthID := fixture.signup("go-oauth-only")
	if _, err := pool.Exec(t.Context(), `UPDATE "users" SET "oauthServer" = $1, "emailVerified" = TRUE WHERE "id" = $2`, "go-oauth-fixture", oauthID); err != nil {
		t.Fatal("could not initialize the provider-backed user")
	}
	if _, err := pool.Exec(t.Context(), `UPDATE "usersSecrets" SET "passwordHash" = NULL WHERE "id" = $1`, oauthID); err != nil {
		t.Fatal("could not initialize provider-backed credentials")
	}
	fixture.call(200, "PATCH", "/api/users/"+oauthID, oauthToken, `{"email":"go-oauth@example.invalid"}`)
	row, err = dataStore.FindByID(t.Context(), "users", oauthID)
	if err != nil || row["email"] != "go-oauth@example.invalid" || row["emailVerified"] != false {
		t.Fatal("provider-backed profile could not change and unverify its email")
	}
	devices, found := bond.Get[*deviceresource.Service](fixture.runtime.Registry(), deviceresource.Category)
	if !found {
		t.Fatal("user sessions did not bond their device store")
	}
	accountStore := store{db: pool, devicesService: devices}
	provider := oauth.User{Subject: "go-avatar-subject", Name: "Go fixture", Avatar: "https://example.invalid/go-private-source.png"}
	image := "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/axHqAAAAABJRU5ErkJggg=="
	if !accountStore.needsOAuthAvatar(t.Context(), "go-oauth-fixture", provider.Subject) {
		t.Fatal("new OAuth account did not request an avatar")
	}
	account, outcome, err := accountStore.oauthLogin(t.Context(), "go-oauth-fixture", provider, &image, randomID(), "go-fixture", time.Now(), false)
	if err != nil || outcome != oauthOutcomeCreated || account["avatar"] != image || accountStore.needsOAuthAvatar(t.Context(), "go-oauth-fixture", provider.Subject) {
		t.Fatal("OAuth provisioning stored the raw URL or missed its verified image")
	}
	userAvatar := "https://example.invalid/go-user-choice.png"
	if _, err = pool.Exec(t.Context(), `UPDATE "users" SET "avatar" = $1 WHERE "id" = $2`, userAvatar, account["id"]); err != nil {
		t.Fatal("could not seed the user's own choice")
	}
	account, outcome, err = accountStore.oauthLogin(t.Context(), "go-oauth-fixture", provider, &image, randomID(), "go-fixture", time.Now(), false)
	if err != nil || outcome != oauthOutcomeExisting || account["avatar"] != userAvatar {
		t.Fatal("OAuth backfill overwrote the account's avatar choice")
	}
}

func typedAccountContract(t *testing.T, fixture resourceFixture) {
	t.Helper()
	accounts := fixture.runtime.Accounts()
	if accounts == nil {
		t.Fatal("the user resource did not expose its typed account service")
	}
	username, email := "go-typed-account", "go-typed@example.invalid"
	const password = "go-typed-fixture-passphrase"
	writer := httptest.NewRecorder()
	created, err := accounts.CreateAccount(t.Context(), writer, userresource.CreateAccountInput{Username: &username, Email: &email, Password: password, Device: "go-device"})
	if err != nil || created.Token == "" || !isID(created.User.ID) || !isID(created.DeviceID) || created.User.Email == nil || *created.User.Email != email {
		t.Fatal("typed account creation did not produce public properties and a device-bound session")
	}
	if writer.Header().Get("Authorization") != "Bearer "+created.Token || len(writer.Result().Cookies()) != 3 {
		t.Fatal("typed session did not write the usual response headers and cookies")
	}
	fixture.call(200, "GET", "/api/users/me", created.Token, "")
	var failure *userresource.AccountError
	if _, err := accounts.CreateAccount(t.Context(), nil, userresource.CreateAccountInput{Username: &username, Password: password}); !errors.As(err, &failure) ||
		failure.Reason != "username-taken" || failure.Field != "username" || failure.ErrorKey != "user.error.usernameUnavailable" {
		t.Fatal("typed account creation did not preserve its structured conflict")
	}
	if ok, err := accounts.CheckPassword(t.Context(), created.User.ID, password); err != nil || !ok {
		t.Fatal("typed password check did not verify the existing credential")
	}
	writer = httptest.NewRecorder()
	if _, err := accounts.SignIn(t.Context(), writer, userresource.SignInInput{Username: username, Password: "go-wrong"}); !errors.As(err, &failure) ||
		failure.Reason != "invalid-credentials" || writer.Header().Get("Authorization") != "" || len(writer.Result().Cookies()) != 0 {
		t.Fatal("invalid credentials issued a session or lost their typed failure")
	}
	signed, err := accounts.SignIn(t.Context(), nil, userresource.SignInInput{Email: email, Password: password})
	if err != nil || signed.User.ID != created.User.ID || signed.DeviceID == created.DeviceID || signed.Token == "" {
		t.Fatal("typed sign-in did not mint a new device for the same user")
	}
	issued, err := accounts.IssueSession(t.Context(), nil, created.User.ID, "go-trusted-route")
	if err != nil || issued.User.ID != created.User.ID || issued.Token == "" || issued.DeviceID == signed.DeviceID {
		t.Fatal("trusted session issuance did not create a fresh device")
	}
	fixture.call(200, "GET", "/api/users/me", issued.Token, "")
}
