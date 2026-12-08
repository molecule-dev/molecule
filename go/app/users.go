package app

import (
	"errors"
	"fmt"
	"net/http"
	"net/mail"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

var usernamePattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,255}$`)

func userError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "user.error."+suffix, message)
}

func invalidCredentials(w http.ResponseWriter) {
	userError(w, http.StatusForbidden, "invalidCredentials", "Invalid credentials.")
}

func normalizeIdentity(w http.ResponseWriter, input *accountInput) bool {
	if input.Username != nil {
		name := strings.TrimSpace(*input.Username)
		if !usernamePattern.MatchString(name) {
			userError(w, http.StatusBadRequest, "usernameInvalid", "Invalid username.")
			return false
		}
		input.Username = &name
	}
	if input.Email != nil {
		email := strings.ToLower(strings.TrimSpace(*input.Email))
		if email == "" {
			input.Email = nil
		} else {
			parsed, err := mail.ParseAddress(email)
			if err != nil || parsed.Address != email || !strings.Contains(email, ".") || len(email) > 1023 {
				userError(w, http.StatusBadRequest, "emailInvalid", "Invalid email address.")
				return false
			}
			input.Email = &email
		}
	}
	if input.Name != nil && utf8.RuneCountInString(*input.Name) > 255 || utf8.RuneCountInString(input.Device) > 255 {
		userError(w, http.StatusBadRequest, "badRequest", "Invalid name.")
		return false
	}
	return true
}

func validPassword(w http.ResponseWriter, password string) bool {
	switch {
	case utf8.RuneCountInString(password) < 8:
		userError(w, http.StatusBadRequest, "passwordTooShort", "Password must be at least 8 characters.")
	case len(password) > 72:
		userError(w, http.StatusBadRequest, "passwordTooLong", "Password is too long.")
	default:
		return true
	}
	return false
}

// credentialConflict keeps native diagnostics private and produces the resource key.
func credentialConflict(w http.ResponseWriter, err error) bool {
	var conflict *database.UniqueViolation
	if !errors.As(err, &conflict) {
		return false
	}
	if strings.Contains(conflict.Constraint, "username") {
		userError(w, http.StatusForbidden, "usernameUnavailable", "Username is unavailable.")
	} else {
		userError(w, http.StatusForbidden, "emailAlreadyRegistered", "Email is already registered.")
	}
	return true
}

func (h handlers) signUp(w http.ResponseWriter, r *http.Request) {
	var input accountInput
	if !httpmiddleware.ParseJSON(r, w, &input) || !normalizeIdentity(w, &input) || !validPassword(w, input.Password) {
		return
	}
	if input.Email == nil && input.Username == nil {
		userError(w, http.StatusBadRequest, "credentialsRequired", "An email or username is required.")
		return
	}
	hash, err := h.passwords.Hash(input.Password)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToHashPassword", "Could not hash the password.")
		return
	}
	userID, deviceID := randomID(), randomID()
	user, err := h.store.createUser(r.Context(), userID, deviceID, hash, h.clock().UTC(), input)
	if err != nil {
		if !credentialConflict(w, err) {
			userError(w, http.StatusInternalServerError, "failedToCreateUser", "Could not create the user.")
		}
		return
	}
	h.writeSignedIn(w, http.StatusCreated, user, userID, deviceID)
}

type loginInput struct {
	Username   string `json:"username"`
	Email      string `json:"email"`
	Password   string `json:"password"`
	ResetToken string `json:"passwordResetToken"`
	Device     string `json:"deviceName"`
	TOTP       string `json:"twoFactorToken"`
	Props      any    `json:"props"`
}

const dummyPasswordHash = "$2a$12$4Pqmo61NY9XfJBO6a0cyj.XcZrHkFfM60kqyiwbu5kT23dIJw9aSe"

func (h handlers) logIn(w http.ResponseWriter, r *http.Request) {
	var input loginInput
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	if input.Props != nil {
		userError(w, http.StatusBadRequest, "credentialsNested", "Provide credentials at the top level.")
		return
	}
	username, email := strings.TrimSpace(input.Username), strings.ToLower(strings.TrimSpace(input.Email))
	if username != "" {
		email = ""
	}
	if username == "" && email == "" || input.Password == "" && input.ResetToken == "" || len(input.Password) > 72 || utf8.RuneCountInString(input.Device) > 255 {
		invalidCredentials(w)
		return
	}
	row, err := h.store.credentials(r.Context(), username, email)
	if err != nil {
		userError(w, http.StatusInternalServerError, "loginFailed", "Login failed.")
		return
	}
	hash, _ := row["passwordHash"].(string)
	probe := hash
	if probe == "" {
		probe = dummyPasswordHash
	}
	resetHash := ""
	matches, compareErr := h.passwords.Compare(input.Password, probe)
	if hash == "" || !matches || compareErr != nil {
		var valid bool
		resetHash, valid = checkResetCredential(input.ResetToken, row, h.clock())
		if !valid {
			invalidCredentials(w)
			return
		}
	}

	userID, _ := row["id"].(string)
	secret, step := "", int64(0)
	if row["twoFactorEnabled"] == true {
		secret, _ = row["twoFactorSecret"].(string)
		if secret == "" {
			userError(w, http.StatusInternalServerError, "twoFactorVerificationUnavailable", "Two-factor verification is unavailable.")
			return
		}
		if input.TOTP == "" {
			httpmiddleware.WriteJSON(w, http.StatusPartialContent, object{"twoFactorRequired": true})
			return
		}
		after := lastTimeStep(row)
		verified, err := twofactor.Verify(h.registry, twofactor.VerifyParams{
			Secret: secret, Token: input.TOTP, Now: h.clock(), AfterTimeStep: &after,
		})
		if err != nil {
			userError(w, http.StatusInternalServerError, "twoFactorVerificationUnavailable", "Two-factor verification is unavailable.")
			return
		}
		step = verified.TimeStep
		if !verified.Valid {
			userError(w, http.StatusForbidden, "invalidTwoFactorToken", "Invalid two-factor code.")
			return
		}
	}
	user, err := h.store.user(r.Context(), userID)
	if err != nil || user == nil {
		userError(w, http.StatusInternalServerError, "loginFailed", "Login failed.")
		return
	}
	deviceID := randomID()
	created, err := h.store.newLoginDevice(r.Context(), userID, deviceID, input.Device, hash, resetHash, secret, step, h.clock().UTC())
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToCreateSession", "Could not create the session.")
		return
	}
	if !created {
		if secret != "" && resetHash == "" {
			userError(w, http.StatusForbidden, "invalidTwoFactorToken", "Invalid two-factor code.")
		} else {
			invalidCredentials(w)
		}
		return
	}
	h.writeSignedIn(w, http.StatusOK, user, userID, deviceID)
}

func (h handlers) writeSignedIn(w http.ResponseWriter, status int, user object, userID, deviceID string) {
	token, err := h.auth.issue(w, userID, deviceID)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToCreateSession", "Could not create the session.")
		return
	}
	httpmiddleware.WriteJSON(w, status, object{"props": user, "user": user, "accessToken": token})
}

func (h handlers) logOut(w http.ResponseWriter, r *http.Request, session identity) {
	_, err := h.store.deleteDevice(r.Context(), session.UserID, session.DeviceID)
	h.auth.clear(w)
	if err != nil {
		userError(w, http.StatusInternalServerError, "logoutFailed", "Could not revoke the session.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"success": true})
}

func (h handlers) profile(w http.ResponseWriter, r *http.Request, session identity, self bool) {
	user, err := h.store.user(r.Context(), session.UserID)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToReadUser", "Could not read the user.")
		return
	}
	if user == nil {
		if self {
			unauthorized(w)
		} else {
			userError(w, http.StatusNotFound, "notFound", "User not found.")
		}
		return
	}
	body := object{"props": user}
	if self {
		body["user"] = user
		if session.headerToken != "" {
			body["accessToken"] = session.headerToken
		}
	}
	secrets, err := h.store.userSecrets(r.Context(), session.UserID)
	if err == nil && secrets != nil {
		body["twoFactorEnabled"] = user["twoFactorEnabled"] == true
		body["hasPendingTwoFactor"] = secrets["pendingTwoFactorSecret"] != nil
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, body)
}

func (h handlers) readSelf(w http.ResponseWriter, r *http.Request, session identity) {
	h.profile(w, r, session, true)
}

func (h handlers) readUser(w http.ResponseWriter, r *http.Request, session identity) {
	h.profile(w, r, session, false)
}

type updateInput struct {
	Username        *string `json:"username"`
	Name            *string `json:"name"`
	Email           *string `json:"email"`
	Avatar          *string `json:"avatar"`
	Bio             *string `json:"bio"`
	CurrentPassword string  `json:"currentPassword"`
}

func (h handlers) updateUser(w http.ResponseWriter, r *http.Request, session identity) {
	var input updateInput
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	profile := accountInput{Username: input.Username, Name: input.Name, Email: input.Email}
	if !normalizeIdentity(w, &profile) {
		return
	}
	fields := object{"updatedAt": h.clock().UTC()}
	for key, value := range map[string]*string{"username": profile.Username, "name": profile.Name, "avatar": input.Avatar, "bio": input.Bio} {
		if value != nil {
			fields[key] = *value
		}
	}
	if input.Avatar != nil && len(*input.Avatar) > 256<<10 || input.Bio != nil && utf8.RuneCountInString(*input.Bio) > 1000 {
		userError(w, http.StatusBadRequest, "badRequest", "Profile field is too long.")
		return
	}
	expectedPassword := ""
	if input.Email != nil {
		current, err := h.store.user(r.Context(), session.UserID)
		if err != nil || current == nil {
			unauthorized(w)
			return
		}
		email, _ := current["email"].(string)
		if profile.Email == nil || *profile.Email != email {
			var verified bool
			expectedPassword, verified = h.checkCurrentPassword(w, r, session.UserID, input.CurrentPassword)
			if !verified {
				return
			}
			fields["email"], fields["emailVerified"] = profile.Email, false
		}
	}
	props, err := h.store.updateUser(r.Context(), session.UserID, expectedPassword, fields)
	if err != nil {
		if !credentialConflict(w, err) {
			userError(w, http.StatusInternalServerError, "failedToUpdateUser", "Could not update the user.")
		}
		return
	}
	if props == nil {
		userError(w, http.StatusNotFound, "notFound", "User not found.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": props})
}

func (h handlers) checkCurrentPassword(w http.ResponseWriter, r *http.Request, userID, password string) (string, bool) {
	if password == "" {
		userError(w, http.StatusBadRequest, "currentPasswordRequired", "Current password is required.")
		return "", false
	}
	row, err := h.store.userSecrets(r.Context(), userID)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToReadUser", "Could not read the user.")
		return "", false
	}
	oldHash, _ := row["passwordHash"].(string)
	ok, compareErr := h.passwords.Compare(password, oldHash)
	if oldHash == "" || !ok || compareErr != nil {
		userError(w, http.StatusForbidden, "currentPasswordIncorrect", "Current password is incorrect.")
		return "", false
	}
	return oldHash, true
}

func (h handlers) updatePassword(w http.ResponseWriter, r *http.Request, session identity) {
	var input struct {
		Current string `json:"currentPassword"`
		New     string `json:"newPassword"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	if input.New == "" {
		userError(w, http.StatusBadRequest, "newPasswordRequired", "New password is required.")
		return
	}
	if !validPassword(w, input.New) {
		return
	}
	row, readErr := h.store.userSecrets(r.Context(), session.UserID)
	if readErr != nil {
		userError(w, http.StatusInternalServerError, "failedToReadUser", "Could not read the user.")
		return
	}
	oldHash, _ := row["passwordHash"].(string)
	if oldHash != "" {
		if input.Current == "" {
			userError(w, http.StatusBadRequest, "currentPasswordRequired", "Current password is required.")
			return
		}
		ok, compareErr := h.passwords.Compare(input.Current, oldHash)
		if !ok || compareErr != nil {
			userError(w, http.StatusForbidden, "currentPasswordIncorrect", "Current password is incorrect.")
			return
		}
	}
	newHash, err := h.passwords.Hash(input.New)
	if err == nil {
		var changed bool
		changed, err = h.store.changePassword(r.Context(), session.UserID, session.DeviceID, oldHash, newHash)
		if err == nil && !changed {
			err = fmt.Errorf("password changed concurrently")
		}
	}
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToUpdatePassword", "Could not update the password.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"success": true})
}

func (h handlers) deleteUser(w http.ResponseWriter, r *http.Request, session identity) {
	if err := h.store.deleteUser(r.Context(), session.UserID); err != nil {
		userError(w, http.StatusInternalServerError, "failedToDeleteUser", "Could not delete the user.")
		return
	}
	h.invalidatePlan(session.UserID)
	h.auth.clear(w)
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": object{"id": session.UserID}})
}

func lastTimeStep(row object) int64 {
	switch step := row["lastTwoFactorTimeStep"].(type) {
	case int64:
		return step
	case int32:
		return int64(step)
	default:
		return -1
	}
}
