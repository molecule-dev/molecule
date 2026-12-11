package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
	deviceresource "github.com/molecule-dev/molecule/go/resources/device"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type accountManager struct {
	store     store
	auth      sessions
	registry  *bond.Registry
	passwords password.Provider
	clock     func() time.Time
	provision *userresource.Provisioner
	events    *requestanalytics.Middleware
}

var _ userresource.AccountService = (*accountManager)(nil)

const dummyPasswordHash = "$2a$12$4Pqmo61NY9XfJBO6a0cyj.XcZrHkFfM60kqyiwbu5kT23dIJw9aSe"

func accountFailure(status int, suffix, message, reason, field string) *userresource.AccountError {
	if reason == "" {
		reason = "invalid"
		if status >= 500 {
			reason = "unavailable"
		}
	}
	return &userresource.AccountError{Status: status, ErrorKey: "user.error." + suffix, Message: message, Reason: reason, Field: field}
}

func unusableCredentials() *userresource.AccountError {
	return accountFailure(http.StatusForbidden, "invalidCredentials", "Invalid credentials.", "invalid-credentials", "")
}

func unavailableSession() *userresource.AccountError {
	return accountFailure(http.StatusInternalServerError, "failedToCreateSession", "Could not create the session.", "", "")
}

func normalizeAccount(input *accountInput) *userresource.AccountError {
	if err := normalizeAccountUsername(input); err != nil {
		return err
	}
	return normalizeAccountProfile(input)
}

func normalizeAccountUsername(input *accountInput) *userresource.AccountError {
	if input.Username != nil {
		name := strings.TrimSpace(*input.Username)
		if !userresource.ValidUsername(name) {
			return accountFailure(http.StatusBadRequest, "usernameInvalid", "Invalid username.", "username-invalid", "username")
		}
		input.Username = &name
	}
	return nil
}

func normalizeAccountProfile(input *accountInput) *userresource.AccountError {
	if input.Email != nil {
		email := strings.ToLower(strings.TrimSpace(*input.Email))
		if email == "" {
			input.Email = nil
		} else {
			parsed, err := mail.ParseAddress(email)
			if err != nil || parsed.Address != email || !validation.IsEmail(email, false) || len(email) > 1023 {
				return accountFailure(http.StatusBadRequest, "emailInvalid", "Invalid email address.", "email-invalid", "email")
			}
			input.Email = &email
		}
	}
	if input.Name != nil && utf8.RuneCountInString(*input.Name) > 255 || utf8.RuneCountInString(input.Device) > 255 {
		return accountFailure(http.StatusBadRequest, "badRequest", "Invalid name.", "", "")
	}
	return nil
}

func passwordFailure(value string, provider password.Provider) *userresource.AccountError {
	switch {
	case userresource.PasswordTooShort(value):
		return accountFailure(http.StatusBadRequest, "passwordTooShort",
			fmt.Sprintf("Password must be at least %d characters", userresource.MinPasswordCharacters), "password-too-short", "password")
	case userresource.PasswordTooLong(value, provider, ""):
		return accountFailure(http.StatusBadRequest, "passwordTooLong",
			fmt.Sprintf("Password must be at most %d characters", passwordMaxLimit(provider)), "password-too-long", "password")
	}
	return nil
}

func accountConflict(err error) *userresource.AccountError {
	var conflict *database.UniqueViolation
	if !errors.As(err, &conflict) {
		return nil
	}
	if strings.Contains(conflict.Constraint, "username") {
		return accountFailure(http.StatusForbidden, "usernameUnavailable", "Username is unavailable.", "username-taken", "username")
	}
	return accountFailure(http.StatusForbidden, "emailAlreadyRegistered", "Email is already registered.", "email-taken", "email")
}

func (a *accountManager) CreateAccount(ctx context.Context, writer http.ResponseWriter, input userresource.CreateAccountInput) (userresource.AccountSession, error) {
	if err := normalizeAccountUsername(&input); err != nil {
		return userresource.AccountSession{}, err
	}
	if input.Password == "" {
		return userresource.AccountSession{}, accountFailure(http.StatusBadRequest, "passwordRequired", "Password is required.", "password-required", "password")
	}
	if err := passwordFailure(input.Password, a.passwords); err != nil {
		return userresource.AccountSession{}, err
	}
	if err := normalizeAccountProfile(&input); err != nil {
		return userresource.AccountSession{}, err
	}
	if input.Email == nil && input.Username == nil {
		return userresource.AccountSession{}, accountFailure(http.StatusBadRequest, "credentialsRequired", "An email or username is required.", "", "")
	}
	hash, err := a.passwords.Hash(input.Password)
	if err != nil {
		return userresource.AccountSession{}, accountFailure(http.StatusInternalServerError, "failedToHashPassword", "Could not hash the password.", "", "")
	}
	userID, deviceID := randomID(), randomID()
	token, err := a.auth.sign(userID, deviceID)
	if err != nil {
		return userresource.AccountSession{}, unavailableSession()
	}
	row, err := a.store.createUser(ctx, userID, deviceID, hash, a.clock().UTC(), input)
	if err != nil {
		if failure := accountConflict(err); failure != nil {
			return userresource.AccountSession{}, failure
		}
		return userresource.AccountSession{}, accountFailure(http.StatusInternalServerError, "failedToCreateUser", "Could not create the user.", "", "")
	}
	recordUserEvent(a.events, "user.signup", userID, analytics.Properties{"method": "password"})
	identifyUser(ctx, a.registry, userID, input.Email, input.Name)
	return a.session(writer, row, token, deviceID), nil
}

func (a *accountManager) SignIn(ctx context.Context, writer http.ResponseWriter, input userresource.SignInInput) (userresource.AccountSession, error) {
	username, email := strings.TrimSpace(input.Username), strings.ToLower(strings.TrimSpace(input.Email))
	if username != "" {
		email = ""
	}
	if username == "" && email == "" || input.Password == "" && input.ResetToken == "" ||
		userresource.PasswordTooLong(input.Password, a.passwords, "") || utf8.RuneCountInString(input.Device) > 255 {
		return a.rejectSignIn()
	}
	row, err := a.store.credentials(ctx, username, email)
	if err != nil {
		return userresource.AccountSession{}, accountFailure(http.StatusInternalServerError, "loginFailed", "Login failed.", "", "")
	}
	hash, _ := row["passwordHash"].(string)
	probe := hash
	checkActual := hash != "" && !userresource.PasswordTooLong(input.Password, a.passwords, hash)
	if !checkActual {
		probe = a.dummyHash()
	}
	resetHash := ""
	matched, compareErr := a.passwords.Compare(input.Password, probe)
	if !checkActual || !matched || compareErr != nil {
		var valid bool
		resetHash, valid = checkResetCredential(input.ResetToken, row, a.clock())
		if !valid {
			return a.rejectSignIn()
		}
	}
	userID, _ := row["id"].(string)
	secret, step, failure := a.verifyTwoFactor(row, input.TOTP)
	if failure != nil {
		switch failure.Reason {
		case "two-factor-required":
			recordUserEvent(a.events, "user.two_factor_required", userID, nil)
		case "two-factor-invalid":
			recordUserEvent(a.events, "user.two_factor_failed", userID, nil)
		}
		return userresource.AccountSession{}, failure
	}
	user, err := a.store.user(ctx, userID)
	if err != nil || user == nil {
		return userresource.AccountSession{}, accountFailure(http.StatusInternalServerError, "loginFailed", "Login failed.", "", "")
	}
	deviceID := randomID()
	token, err := a.auth.sign(userID, deviceID)
	if err != nil {
		return userresource.AccountSession{}, unavailableSession()
	}
	created, err := a.store.newLoginDevice(ctx, userID, deviceID, input.Device, hash, resetHash, secret, step, a.clock().UTC())
	if err != nil {
		return userresource.AccountSession{}, unavailableSession()
	}
	if !created {
		if secret != "" && resetHash == "" {
			recordUserEvent(a.events, "user.two_factor_failed", userID, nil)
			return userresource.AccountSession{}, accountFailure(http.StatusForbidden, "invalidTwoFactorToken", "Invalid two-factor code.", "two-factor-invalid", "twoFactorToken")
		}
		return a.rejectSignIn()
	}
	method := "password"
	if resetHash != "" {
		method = "reset_token"
	}
	recordUserEvent(a.events, "user.login", userID, analytics.Properties{"method": method})
	a.notifyOtherDevices(ctx, userID, deviceID, input.Device)
	return a.session(writer, user, token, deviceID), nil
}

func (a *accountManager) notifyOtherDevices(ctx context.Context, userID, currentDeviceID, deviceName string) {
	if a.registry == nil || a.store.devicesService == nil {
		return
	}
	provider, ok := pushnotifications.GetProvider(a.registry)
	if !ok {
		return
	}
	devices, err := a.store.devicesService.GetWithPushSubscription(ctx, userID)
	if err != nil || len(devices) == 0 {
		return
	}
	if strings.TrimSpace(deviceName) == "" {
		deviceName = "Unknown"
	}
	translator, _ := bond.Get[i18n.Provider](a.registry, i18n.Category)
	title := i18n.Translate(translator, "user.notification.newLogin", nil, i18n.Options{Fallback: "New Login"})
	body := i18n.Translate(translator, "user.notification.newLoginBody", map[string]any{"deviceName": deviceName}, i18n.Options{Fallback: "New login from " + deviceName + "."})
	payload := pushnotifications.Payload{
		Title: title,
		Options: &pushnotifications.Display{
			Body: body,
			Data: map[string]any{
				"titleKey": "user.notification.newLogin",
				"bodyKey":  "user.notification.newLoginBody",
			},
		},
	}
	log, hasLog := bond.Get[logger.Logger](a.registry, logger.Category)
	for _, dev := range devices {
		if dev.ID == currentDeviceID || len(dev.PushSubscription) == 0 {
			continue
		}
		var sub pushnotifications.Subscription
		if err := json.Unmarshal(dev.PushSubscription, &sub); err != nil {
			continue
		}
		if _, err := provider.Send(ctx, sub, payload, nil); err != nil && hasLog {
			log.Log(ctx, logger.Warn, "Failed to send login push notification", logger.Field{Key: "deviceId", Value: dev.ID})
		}
	}
}

func (a *accountManager) rejectSignIn() (userresource.AccountSession, error) {
	recordUserEvent(a.events, "user.login_failed", "", analytics.Properties{"reason": "invalid_credentials"})
	return userresource.AccountSession{}, unusableCredentials()
}

func (a *accountManager) verifyTwoFactor(row object, token string) (string, int64, *userresource.AccountError) {
	if row["twoFactorEnabled"] != true {
		return "", 0, nil
	}
	secret, _ := row["twoFactorSecret"].(string)
	if secret == "" {
		return "", 0, accountFailure(http.StatusInternalServerError, "twoFactorVerificationUnavailable", "Two-factor verification is unavailable.", "", "")
	}
	if token == "" {
		return "", 0, &userresource.AccountError{Status: http.StatusPartialContent, ErrorKey: "user.twoFactorRequired",
			Message: "A two-factor code is required.", Reason: "two-factor-required", Field: "twoFactorToken"}
	}
	after := lastTimeStep(row)
	verified, err := twofactor.Verify(a.registry, twofactor.VerifyParams{Secret: secret, Token: token, Now: a.clock(), AfterTimeStep: &after})
	if err != nil {
		return "", 0, accountFailure(http.StatusInternalServerError, "twoFactorVerificationUnavailable", "Two-factor verification is unavailable.", "", "")
	}
	if !verified.Valid {
		return "", 0, accountFailure(http.StatusForbidden, "invalidTwoFactorToken", "Invalid two-factor code.", "two-factor-invalid", "twoFactorToken")
	}
	return secret, verified.TimeStep, nil
}

func (a *accountManager) CheckPassword(ctx context.Context, userID, candidate string) (bool, error) {
	if !isID(userID) || candidate == "" || userresource.PasswordTooLong(candidate, a.passwords, "") {
		return false, nil
	}
	row, err := a.store.userSecrets(ctx, userID)
	if err != nil {
		return false, accountFailure(http.StatusInternalServerError, "failedToReadUser", "Could not read the user.", "", "")
	}
	hash, _ := row["passwordHash"].(string)
	if hash == "" || userresource.PasswordTooLong(candidate, a.passwords, hash) {
		_, _ = a.passwords.Compare(candidate, a.dummyHash())
		return false, nil
	}
	valid, err := a.passwords.Compare(candidate, hash)
	return valid && err == nil, nil
}

func (a *accountManager) dummyHash() string {
	if policy, ok := a.passwords.(password.CredentialPolicy); ok {
		if hash := policy.DummyHash(); hash != "" {
			return hash
		}
	}
	return dummyPasswordHash
}

func (a *accountManager) IssueSession(ctx context.Context, writer http.ResponseWriter, userID, deviceName string) (userresource.AccountSession, error) {
	if !isID(userID) || utf8.RuneCountInString(deviceName) > 255 {
		return userresource.AccountSession{}, unusableCredentials()
	}
	row, err := a.store.user(ctx, userID)
	if err != nil {
		return userresource.AccountSession{}, accountFailure(http.StatusInternalServerError, "failedToReadUser", "Could not read the user.", "", "")
	}
	if row == nil {
		return userresource.AccountSession{}, accountFailure(http.StatusNotFound, "notFound", "User not found.", "", "")
	}
	deviceID := randomID()
	token, err := a.auth.sign(userID, deviceID)
	if err != nil {
		return userresource.AccountSession{}, unavailableSession()
	}
	if err := deviceresource.Insert(ctx, a.store.db, userID, deviceID, deviceName, a.clock().UTC()); err != nil {
		return userresource.AccountSession{}, unavailableSession()
	}
	return a.session(writer, row, token, deviceID), nil
}

func (a *accountManager) ProvisionUser(ctx context.Context, input userresource.ProvisionInput) userresource.ProvisionResult {
	return a.provision.ProvisionUser(ctx, input)
}

func (a *accountManager) session(writer http.ResponseWriter, row object, token, deviceID string) userresource.AccountSession {
	a.auth.write(writer, token, deviceID)
	return userresource.AccountSession{User: userresource.AccountFromRecord(row), Token: token, DeviceID: deviceID}
}
