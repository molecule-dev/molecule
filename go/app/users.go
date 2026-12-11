package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

func userError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "user.error."+suffix, message)
}

func writeErrorParams(w http.ResponseWriter, status int, key, fallback string, params map[string]any) {
	httpmiddleware.WriteJSON(w, status, httpmiddleware.ErrorBody{
		Error:    httpmiddleware.ErrorMessage(w, key, fallback, params),
		ErrorKey: key,
	})
}

func passwordMaxLimit(provider password.Provider) int {
	maxBytes := userresource.MaxPasswordBytes
	if policy, ok := provider.(password.CredentialPolicy); ok {
		if limit := policy.MaxPasswordBytes(""); limit > 0 {
			maxBytes = limit
		}
	}
	return min(maxBytes, userresource.MaxPasswordCharacters)
}

func (h handlers) normalizeIdentity(w http.ResponseWriter, input *accountInput) bool {
	if err := normalizeAccount(input); err != nil {
		h.writeAccountError(w, err)
		return false
	}
	return true
}

func (h handlers) validPassword(w http.ResponseWriter, value string) bool {
	if failure := passwordFailure(value, h.passwords); failure != nil {
		h.writeAccountError(w, failure)
		return false
	}
	return true
}

func (h handlers) credentialConflict(w http.ResponseWriter, err error) bool {
	if failure := accountConflict(err); failure != nil {
		h.writeAccountError(w, failure)
		return true
	}
	return false
}

func (h handlers) signUp(w http.ResponseWriter, r *http.Request) {
	var request struct {
		userresource.CreateAccountInput
		User json.RawMessage `json:"user"`
	}
	if !httpmiddleware.ParseJSON(r, w, &request) {
		return
	}
	input := request.CreateAccountInput
	if input.Password == "" && len(request.User) > 0 {
		var nested map[string]json.RawMessage
		_ = json.Unmarshal(request.User, &nested)
		if _, hasPassword := nested["password"]; hasPassword {
			if err := normalizeAccountUsername(&input); err != nil {
				h.writeAccountError(w, err)
				return
			}
			userError(w, http.StatusBadRequest, "bodyNestedUnderUser", `This body nests its fields under "user"; send username, email and password at the top level.`)
			return
		}
	}
	session, err := h.accounts.CreateAccount(r.Context(), w, input)
	if err == nil && h.auth.honoContract {
		user := session.User
		props := object{"id": user.ID, "createdAt": user.CreatedAt, "updatedAt": user.UpdatedAt}
		if user.Username != nil {
			props["username"] = user.Username
		}
		if user.Name != nil {
			props["name"] = user.Name
		}
		fields, _ := httpmiddleware.ParsedBody(r).Value.(map[string]any)
		if _, emailProvided := fields["email"]; emailProvided || input.Email != nil {
			props["email"] = user.Email
		}
		httpmiddleware.WriteJSON(w, http.StatusCreated, object{"props": props, "user": props, "accessToken": session.Token})
		return
	}
	h.writeAccountResult(w, http.StatusCreated, session, err)
}

func (h handlers) logIn(w http.ResponseWriter, r *http.Request) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return
	}
	if envelope, nested := nestedLoginCredentials(raw); nested {
		name, truncated := wiretext.Prefix(envelope, 128)
		if truncated {
			name += "…"
		}
		quoted, _ := json.Marshal(name)
		const key = "user.error.credentialsNested"
		fallback := fmt.Sprintf("This login endpoint reads credentials at the top level, but this body nests them under %s. Set loginEndpoint to the route that unwraps this envelope, or use createRequestHandler with mapRequest to unwrap req.body[%s] before handlers.logIn.", quoted, quoted)
		message := httpmiddleware.ErrorMessage(w, key, fallback, map[string]any{"envelope": string(quoted)})
		httpmiddleware.WriteJSON(w, http.StatusBadRequest, httpmiddleware.ErrorBody{ErrorKey: key, Error: message})
		return
	}
	var input userresource.SignInInput
	if err := json.Unmarshal(raw, &input); err != nil {
		httpmiddleware.WriteError(w, http.StatusBadRequest, "middleware.bodyParser.invalidJson", "Invalid JSON request body.")
		return
	}
	session, err := h.accounts.SignIn(r.Context(), w, input)
	h.writeAccountResult(w, http.StatusOK, session, err)
}

// nestedLoginCredentials recognizes an envelope before looking up any account.
// Top-level credentials take precedence over an unrelated nested object.
func nestedLoginCredentials(raw json.RawMessage) (string, bool) {
	reader := json.NewDecoder(bytes.NewReader(raw))
	start, err := reader.Token()
	if err != nil || start != json.Delim('{') {
		return "", false
	}
	var envelope string
	found := false
	for reader.More() {
		key, err := reader.Token()
		name, ok := key.(string)
		if err != nil || !ok {
			return "", false
		}
		switch name {
		case "username", "email", "password", "passwordResetToken":
			return "", false
		}
		var value json.RawMessage
		if err := reader.Decode(&value); err != nil {
			return "", false
		}
		if found || len(value) == 0 || value[0] != '{' {
			continue
		}
		var object map[string]json.RawMessage
		if err := json.Unmarshal(value, &object); err != nil {
			continue
		}
		hasString := func(field string) bool {
			raw := object[field]
			return len(raw) > 0 && raw[0] == '"'
		}
		if (hasString("username") || hasString("email")) && (hasString("password") || hasString("passwordResetToken")) {
			envelope, found = name, true
		}
	}
	return envelope, found
}

func (h handlers) writeAccountResult(w http.ResponseWriter, status int, session userresource.AccountSession, err error) {
	if err == nil {
		httpmiddleware.WriteJSON(w, status, object{"props": session.User, "user": session.User, "accessToken": session.Token})
		return
	}
	var failure *userresource.AccountError
	if errors.As(err, &failure) {
		if failure.Status == http.StatusPartialContent {
			httpmiddleware.WriteJSON(w, http.StatusPartialContent, object{"twoFactorRequired": true})
			return
		}
		h.writeAccountError(w, failure)
		return
	}
	userError(w, http.StatusInternalServerError, "loginFailed", "Login failed.")
}

func (h handlers) writeAccountError(w http.ResponseWriter, err *userresource.AccountError) {
	switch err.ErrorKey {
	case "user.error.passwordTooShort":
		writeErrorParams(w, err.Status, err.ErrorKey, err.Message, map[string]any{"min": userresource.MinPasswordCharacters})
	case "user.error.passwordTooLong":
		writeErrorParams(w, err.Status, err.ErrorKey, err.Message, map[string]any{"max": passwordMaxLimit(h.passwords)})
	default:
		httpmiddleware.WriteError(w, err.Status, err.ErrorKey, err.Message)
	}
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
	if _, err := h.store.deleteDevice(r.Context(), session.UserID, session.DeviceID); err != nil {
		if log, ok := bond.Get[logger.Logger](h.registry, logger.Category); ok {
			log.Log(r.Context(), logger.Warn, "Failed to delete device on logout", logger.Field{Key: "userId", Value: session.UserID})
		}
	}
	h.auth.clear(w)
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
	if plans, ok := bond.Get[payments.PlanService](h.registry, payments.PlanCategory); ok {
		planKey, _ := user["planKey"].(string)
		if plan, found := plans.FindByKey(planKey); found {
			info := struct {
				payments.Plan
				IsExpired  bool    `json:"isExpired"`
				ExpiresAt  *string `json:"expiresAt,omitempty"`
				AutoRenews bool    `json:"autoRenews"`
			}{
				Plan:       plan,
				AutoRenews: user["planAutoRenews"] == true,
			}
			if raw, ok := user["planExpiresAt"].(string); ok && raw != "" {
				info.ExpiresAt = &raw
				if parsed, parseErr := time.Parse(time.RFC3339Nano, raw); parseErr == nil {
					info.IsExpired = parsed.Before(h.clock())
				}
			}
			body["plan"] = info
		} else {
			body["plan"] = plans.Default()
		}
	}
	secrets, err := h.store.userSecrets(r.Context(), session.UserID)
	if err == nil && secrets != nil {
		body["twoFactorEnabled"] = user["twoFactorEnabled"] == true
		pending, _ := secrets["pendingTwoFactorSecret"].(string)
		body["hasPendingTwoFactor"] = pending != ""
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
	Username        *string         `json:"username"`
	Name            *string         `json:"name"`
	Email           profileValue    `json:"email"`
	Avatar          profileValue    `json:"avatar"`
	Bio             profileValue    `json:"bio"`
	OAuthData       json.RawMessage `json:"oauthData"`
	CurrentPassword string          `json:"currentPassword"`
}

type profileValue struct {
	set   bool
	value *string
}

func (value *profileValue) UnmarshalJSON(raw []byte) error {
	value.set = true
	return json.Unmarshal(raw, &value.value)
}

func (h handlers) updateUser(w http.ResponseWriter, r *http.Request, session identity) {
	var input updateInput
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	profile := accountInput{Username: input.Username, Name: input.Name, Email: input.Email.value}
	if input.Username != nil && strings.TrimSpace(*input.Username) == "" {
		userError(w, http.StatusBadRequest, "usernameCannotBeEmpty", "Username cannot be empty.")
		return
	}
	if !h.normalizeIdentity(w, &profile) {
		return
	}
	fields := object{}
	for key, value := range map[string]*string{"username": profile.Username, "name": profile.Name} {
		if value != nil {
			fields[key] = *value
		}
	}
	if input.Avatar.set {
		if input.Avatar.value != nil {
			if _, truncated := wiretext.Prefix(*input.Avatar.value, userresource.MaxAvatarLength); truncated {
				userProfileLimit(w, "avatarTooLarge", "Avatar must be {{max}} characters or fewer.", userresource.MaxAvatarLength)
				return
			}
			if *input.Avatar.value == "" {
				input.Avatar.value = nil
			}
		}
		fields["avatar"] = input.Avatar.value
	}
	if input.Bio.set {
		if input.Bio.value != nil {
			if _, truncated := wiretext.Prefix(*input.Bio.value, userresource.MaxBioLength); truncated {
				userProfileLimit(w, "bioTooLong", "Bio must be {{max}} characters or fewer.", userresource.MaxBioLength)
				return
			}
		}
		fields["bio"] = input.Bio.value
	}
	if len(input.OAuthData) != 0 {
		if input.OAuthData[0] != '{' {
			userError(w, http.StatusBadRequest, "oauthDataInvalid", "oauthData must be an object.")
			return
		}
		fields["oauthData"] = string(input.OAuthData)
	}
	expectedPassword := ""
	if input.Email.set {
		current, err := h.store.user(r.Context(), session.UserID)
		if err != nil {
			userError(w, http.StatusInternalServerError, "failedToReadUser", "Could not read the user.")
			return
		}
		if current == nil {
			userError(w, http.StatusNotFound, "notFound", "User not found.")
			return
		}
		email, _ := current["email"].(string)
		next := ""
		if profile.Email != nil {
			next = *profile.Email
		}
		if next != email {
			var verified bool
			expectedPassword, verified = h.authorizeEmailChange(w, r, session.UserID, input.CurrentPassword)
			if !verified {
				return
			}
			fields["email"], fields["emailVerified"] = profile.Email, false
		}
	}
	if len(fields) == 0 && !input.Email.set {
		userError(w, http.StatusBadRequest, "noUpdatableFields", "No updatable fields were provided.")
		return
	}
	fields["updatedAt"] = h.clock().UTC()
	props, err := h.store.updateUser(r.Context(), session.UserID, expectedPassword, fields)
	if err != nil {
		if errors.Is(err, errUserCredentialsChanged) {
			userError(w, http.StatusForbidden, "currentPasswordIncorrect", "Current password is incorrect.")
			return
		}
		if !h.credentialConflict(w, err) {
			userError(w, http.StatusInternalServerError, "failedToUpdateUser", "Could not update the user.")
		}
		return
	}
	if props == nil {
		userError(w, http.StatusNotFound, "notFound", "User not found.")
		return
	}
	if h.resourceEvents != nil {
		var changed []string
		for _, field := range []string{"username", "name", "emailVerified", "email", "avatar", "bio", "oauthData"} {
			if _, wrote := fields[field]; wrote || field == "email" && input.Email.set {
				changed = append(changed, field)
			}
		}
		recordUserEvent(h.resourceEvents, "user.profile_updated", session.UserID, analytics.Properties{"fields": changed})
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": props})
}

func userProfileLimit(w http.ResponseWriter, suffix, message string, limit int) {
	key := "user.error." + suffix
	httpmiddleware.WriteJSON(w, http.StatusBadRequest, httpmiddleware.ErrorBody{
		Error: httpmiddleware.ErrorMessage(w, key, strings.ReplaceAll(message, "{{max}}", fmt.Sprint(limit)), map[string]any{"max": limit}), ErrorKey: key,
	})
}

func (h handlers) authorizeEmailChange(w http.ResponseWriter, r *http.Request, userID, password string) (string, bool) {
	row, err := h.store.userSecrets(r.Context(), userID)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToReadUser", "Could not read the user.")
		return "", false
	}
	oldHash, _ := row["passwordHash"].(string)
	if row != nil && oldHash == "" {
		return "", true
	}
	if password == "" {
		userError(w, http.StatusBadRequest, "currentPasswordRequired", "Current password is required.")
		return "", false
	}
	ok, compareErr := h.compareStoredPassword(password, oldHash)
	if oldHash == "" || !ok || compareErr != nil {
		userError(w, http.StatusForbidden, "currentPasswordIncorrect", "Current password is incorrect.")
		return "", false
	}
	return oldHash, true
}

func (h handlers) compareStoredPassword(candidate, encoded string) (bool, error) {
	if userresource.PasswordTooLong(candidate, h.passwords, encoded) {
		return false, nil
	}
	return h.passwords.Compare(candidate, encoded)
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
	if !h.validPassword(w, input.New) {
		return
	}
	row, readErr := h.store.userSecrets(r.Context(), session.UserID)
	if readErr != nil {
		userError(w, http.StatusInternalServerError, "failedToUpdatePassword", "Could not update the password.")
		return
	}
	oldHash, _ := row["passwordHash"].(string)
	if oldHash != "" {
		if input.Current == "" {
			userError(w, http.StatusBadRequest, "currentPasswordRequired", "Current password is required.")
			return
		}
		ok, compareErr := h.compareStoredPassword(input.Current, oldHash)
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
	recordUserEvent(h.resourceEvents, "user.password_changed", session.UserID, nil)
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"success": true})
}

func (h handlers) deleteUser(w http.ResponseWriter, r *http.Request, session identity) {
	deleted, err := h.store.deleteUser(r.Context(), session.UserID)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToDeleteUser", "Could not delete the user.")
		return
	}
	if !deleted {
		userError(w, http.StatusNotFound, "notFound", "User not found.")
		return
	}
	h.invalidatePlan(session.UserID)
	h.auth.clear(w)
	recordUserEvent(h.resourceEvents, "user.deleted", session.UserID, nil)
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
