package app

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

const oauthFlowDuration = 5 * time.Minute

type oauthConfig struct {
	registry  *bond.Registry
	appOrigin string
	revokeAPI bool
}

type oauthLoginInput struct {
	Server string `json:"server"`
	Code   string `json:"code"`
	State  string `json:"state"`
	Device string `json:"deviceName"`
}

func configuredOrigin(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	origin, err := url.Parse(raw)
	if err != nil || !oauth.TrustedURL(origin) || origin.Path != "" && origin.Path != "/" || origin.ForceQuery || origin.RawQuery != "" || origin.Fragment != "" {
		return "", errors.New("app: OAuth origin must be an HTTPS origin or a loopback HTTP origin")
	}
	return origin.Scheme + "://" + origin.Host, nil
}

func safeReturnPath(input string) string {
	if len(input) > 1024 || !strings.HasPrefix(input, "/") || strings.HasPrefix(input, "//") || strings.ContainsAny(input, "\\\r\n\t") {
		return ""
	}
	path, err := url.Parse(input)
	if err != nil || path.IsAbs() || path.Host != "" || path.Fragment != "" || strings.HasPrefix(path.Path, "//") || strings.ContainsAny(path.Path, "\\\r\n\t") {
		return ""
	}
	return path.String()
}

func flowTokens() (state, verifier, challenge string) {
	var input [32]byte
	rand.Read(input[:])
	state = hex.EncodeToString(input[:])
	rand.Read(input[:])
	verifier = base64.RawURLEncoding.EncodeToString(input[:])
	sum := sha256.Sum256([]byte(verifier))
	return state, verifier, base64.RawURLEncoding.EncodeToString(sum[:])
}

func flowDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func (h handlers) oauthAuthorize(w http.ResponseWriter, r *http.Request) {
	server := chi.URLParam(r, "provider")
	provider, ok := oauth.GetAuthorizer(h.oauth.registry, server)
	if !ok {
		userError(w, http.StatusNotFound, "oauthServerNotConfigured", "OAuth provider is unavailable.")
		return
	}
	state, verifier, challenge := flowTokens()
	path := safeReturnPath(r.URL.Query().Get("redirect_to"))
	redirectURI := h.oauth.appOrigin
	if form, ok := provider.(oauth.FormPostAuthorizer); ok && form.UsesFormPost() {
		if redirectURI == "" || !h.auth.cookiesEnabled() {
			userError(w, http.StatusServiceUnavailable, "oauthServerNotConfigured", "OAuth provider is unavailable.")
			return
		}
		redirectURI += oauthFormPostPath(server)
	} else if redirectURI != "" {
		redirectURI += path
	}
	authorizeURL, err := provider.Authorize(oauth.Authorization{State: state, Challenge: challenge, ChallengeMethod: oauth.S256, RedirectURI: redirectURI})
	if errors.Is(err, oauth.ErrAuthorizationUnavailable) {
		userError(w, http.StatusNotFound, "oauthServerNotConfigured", "OAuth provider is unavailable.")
		return
	}
	if err != nil || !oauth.TrustedURL(authorizeURL) {
		userError(w, http.StatusServiceUnavailable, "oauthServerNotConfigured", "OAuth provider is unavailable.")
		return
	}
	if err = h.store.createOAuthFlow(r.Context(), h.clock().UTC(), state, verifier, server, redirectURI); err != nil {
		userError(w, http.StatusInternalServerError, "failedToCreateSession", "Could not create the session.")
		return
	}
	age := int(oauthFlowDuration.Seconds())
	h.auth.cookie(w, h.auth.cookieName("oauth_state"), state, true, age)
	h.auth.cookie(w, h.auth.cookieName("oauth_verifier"), verifier, true, age)
	h.auth.cookie(w, h.auth.cookieName("oauth_redirect"), url.PathEscape(path), true, age)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Location", authorizeURL.String())
	w.WriteHeader(http.StatusFound)
}

func (h handlers) logInOAuth(w http.ResponseWriter, r *http.Request) {
	var input oauthLoginInput
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	h.completeOAuthLogin(w, r, input, "")
}

func (h handlers) completeOAuthLogin(w http.ResponseWriter, r *http.Request, input oauthLoginInput, browserLocation string) {
	if input.Server == "" || input.Code == "" || len(input.Code) > 4096 || len(input.Device) > 255 {
		userError(w, http.StatusBadRequest, "badRequest", "Invalid OAuth login request.")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	state, validState := httpmiddleware.Cookie(r, h.auth.cookieName("oauth_state"))
	verifier, validVerifier := httpmiddleware.Cookie(r, h.auth.cookieName("oauth_verifier"))
	for _, name := range []string{"oauth_state", "oauth_verifier", "oauth_redirect"} {
		h.auth.cookie(w, h.auth.cookieName(name), "", true, -1)
	}
	if !validState || !validVerifier || len(state) != 64 || len(verifier) != 43 || subtle.ConstantTimeCompare([]byte(state), []byte(input.State)) != 1 {
		userError(w, http.StatusForbidden, "oauthStateMismatch", "OAuth state mismatch.")
		return
	}
	provider, known := oauth.GetVerifier(h.oauth.registry, input.Server)
	if !known {
		userError(w, http.StatusBadRequest, "oauthServerNotConfigured", "OAuth provider is unavailable.")
		return
	}
	now := h.clock().UTC()
	redirectURI, accepted, err := h.store.consumeOAuthFlow(r.Context(), now, state, verifier, input.Server)
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToCreateSession", "Could not create the session.")
		return
	}
	if !accepted {
		userError(w, http.StatusForbidden, "oauthStateMismatch", "OAuth state mismatch.")
		return
	}
	user, err := provider.Verify(r.Context(), oauth.Exchange{Code: input.Code, Verifier: verifier, RedirectURI: redirectURI})
	if errors.Is(err, oauth.ErrRejected) || err == nil && (user.Subject == "" || len(user.Subject) > 255) {
		userError(w, http.StatusForbidden, "oauthVerificationFailed", "OAuth verification failed.")
		return
	}
	if err != nil {
		userError(w, http.StatusInternalServerError, "oauthVerificationFailed", "OAuth verification failed.")
		return
	}
	deviceID := randomID()
	var avatar *string
	if user.Avatar != "" && h.store.needsOAuthAvatar(r.Context(), input.Server, user.Subject) {
		if image := userresource.FetchAvatarDataURI(r.Context(), user.Avatar); image != "" {
			avatar = &image
		}
	}
	account, err := h.store.oauthLogin(r.Context(), input.Server, user, avatar, deviceID, input.Device, now, h.oauth.revokeAPI)
	if errors.Is(err, errOAuthTwoFactorRequired) {
		const key = "user.error.twoFactorRequiresPassword"
		httpmiddleware.WriteJSON(w, http.StatusForbidden, object{
			"error":    httpmiddleware.ErrorMessage(w, key, "Two-factor authentication is enabled on this account. Sign in with your email and password to continue."),
			"errorKey": key, "twoFactorRequired": true,
		})
		return
	}
	if errors.Is(err, errOAuthEmailCollision) {
		userError(w, http.StatusConflict, "oauthEmailCollision", "An account already exists for this email.")
		return
	}
	if err != nil {
		userError(w, http.StatusInternalServerError, "failedToCreateUser", "Could not create the user.")
		return
	}
	id, _ := account["id"].(string)
	if browserLocation != "" {
		if _, err := h.auth.issue(w, id, deviceID); err != nil {
			userError(w, http.StatusInternalServerError, "failedToCreateSession", "Could not create the session.")
			return
		}
		w.Header().Del("Authorization")
		http.Redirect(w, r, browserLocation, http.StatusSeeOther)
		return
	}
	h.writeSignedIn(w, http.StatusOK, account, id, deviceID)
}
