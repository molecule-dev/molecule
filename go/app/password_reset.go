package app

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"html"
	"net/http"
	"net/mail"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

const resetLifetime = time.Hour

type resetEmail struct {
	transport  emails.Transport
	from       mail.Address
	origin     *url.URL
	appName    string
	translator i18n.Provider
	log        logger.Logger
}

func (h handlers) forgotPassword(w http.ResponseWriter, r *http.Request) {
	var input struct{ Email string }
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	if input.Email == "" {
		userError(w, http.StatusBadRequest, "emailRequired", "Email is required.")
		return
	}
	transport := h.reset.transport
	if bonded, ok := bond.Get[emails.Transport](h.registry, emails.Category); ok {
		transport = bonded
	}
	if transport == nil {
		userError(w, http.StatusNotImplemented, "passwordResetUnavailable", "Password reset is not available.")
		return
	}
	email := strings.ToLower(strings.TrimSpace(input.Email))
	if email == "" {
		httpmiddleware.WriteJSON(w, http.StatusOK, object{"success": true})
		return
	}
	credential := make([]byte, 32)
	rand.Read(credential)
	token := hex.EncodeToString(credential)
	id, err := h.store.beginPasswordReset(r.Context(), email, resetDigest(token), h.clock().UTC())
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToProcessPasswordReset", "Could not process the password reset.")
		return
	}
	if id != "" {
		if sendErr := h.reset.send(r, transport, email, token); sendErr != nil && h.reset.log != nil {
			h.reset.log.Log(r.Context(), logger.Warn, "Password reset email delivery failed")
		}
		recordUserEvent(h.resourceEvents, "user.password_reset_requested", id, nil)
	}
	// The same response covers unknown users, queued mail, and transport failures.
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"success": true})
}

func (e resetEmail) send(r *http.Request, transport emails.Transport, email, token string) error {
	localized := func(key, fallback string, values map[string]any) string {
		return i18n.Translate(e.translator, key, values, i18n.Options{Fallback: fallback})
	}
	const (
		subjectKey = "user.email.passwordResetSubject"
		textKey    = "user.email.passwordResetText"
		htmlKey    = "user.email.passwordResetHtml"
	)
	subject := localized(subjectKey, "Reset your {{appName}} password", map[string]any{"appName": e.appName})
	text := localized(textKey, "Your password reset code is {{token}}", map[string]any{"token": token})
	htmlBody := localized(htmlKey, "<p>Your password reset code is {{token}}</p>", map[string]any{"token": token})
	if e.origin != nil {
		link := e.origin.ResolveReference(&url.URL{Path: "/reset-password"})
		query := url.Values{"token": {token}, "email": {email}}
		link.RawQuery = query.Encode()
		text += "\n\n" + localized("user.email.passwordResetLink", "Reset your password: {{url}}", map[string]any{"url": link.String()})
		htmlBody += localized("user.email.passwordResetHtmlLink", `<p><a href="{{url}}">Reset your password</a></p>`,
			map[string]any{"url": html.EscapeString(link.String())})
	}
	from := e.from
	if from.Address == "" {
		from = mail.Address{Address: "no-reply@molecule.invalid"}
	}
	_, err := transport.SendMail(r.Context(), emails.Message{
		From: from, To: []mail.Address{{Address: email}}, Subject: subject, Text: text, HTML: htmlBody,
		SubjectKey: subjectKey, TextKey: textKey, HTMLKey: htmlKey,
	})
	return err
}

func (h handlers) resetPassword(w http.ResponseWriter, r *http.Request) {
	var input struct{ Token, Password string }
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	if input.Token == "" {
		userError(w, http.StatusBadRequest, "tokenRequired", "Token is required.")
		return
	}
	if input.Password == "" {
		userError(w, http.StatusBadRequest, "newPasswordRequired", "New password is required.")
		return
	}
	if !h.validPassword(w, input.Password) {
		return
	}
	if len(input.Token) > 4096 {
		userError(w, http.StatusUnauthorized, "invalidToken", "Invalid token.")
		return
	}
	hash := resetDigest(input.Token)
	now := h.clock().UTC()
	user, err := h.store.resetUser(r.Context(), hash, now)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToUpdatePassword", "Could not reset the password.")
		return
	}
	if user == "" {
		userError(w, http.StatusUnauthorized, "invalidToken", "Invalid token.")
		return
	}
	password, err := h.passwords.Hash(input.Password)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToUpdatePassword", "Could not reset the password.")
		return
	}
	changed, err := h.store.resetPassword(r.Context(), user, hash, password, h.clock().UTC())
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToUpdatePassword", "Could not reset the password.")
		return
	}
	if !changed {
		userError(w, http.StatusUnauthorized, "invalidToken", "Invalid token.")
		return
	}
	recordUserEvent(h.resourceEvents, "user.password_reset_completed", user, nil)
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"success": true})
}

func resetDigest(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func checkResetCredential(input string, credential object, now time.Time) (string, bool) {
	recorded, _ := credential["passwordResetToken"].(string)
	raw, _ := credential["passwordResetTokenAt"].(string)
	if input == "" || len(input) > 4096 || recorded == "" || raw == "" {
		return "", false
	}
	issued, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || now.Sub(issued) < 0 || now.Sub(issued) > resetLifetime {
		return "", false
	}
	hash := resetDigest(input)
	return hash, subtle.ConstantTimeCompare([]byte(hash), []byte(recorded)) == 1
}
