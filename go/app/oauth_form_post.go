package app

import (
	"encoding/hex"
	"html/template"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

var oauthContinuation = template.Must(template.New("oauth-continuation").Parse(`<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Continue sign-in</title>
<form method="post" action="{{.Path}}">
<input type="hidden" name="code" value="{{.Code}}">
<input type="hidden" name="state" value="{{.State}}">
<input type="hidden" name="continue" value="1">
<button type="submit">Continue sign-in</button>
</form><script nonce="{{.Nonce}}">document.forms[0].submit()</script></html>`))

func oauthFormPostPath(provider string) string {
	return "/api/users/oauth/" + url.PathEscape(provider) + "/callback"
}

func (h handlers) oauthFormPost(w http.ResponseWriter, r *http.Request) {
	server := chi.URLParam(r, "provider")
	authorizer, _ := oauth.GetAuthorizer(h.oauth.registry, server)
	form, available := authorizer.(oauth.FormPostAuthorizer)
	if !available || !form.UsesFormPost() || h.oauth.appOrigin == "" || !h.auth.cookiesEnabled() {
		userError(w, http.StatusNotFound, "oauthServerNotConfigured", "OAuth provider is unavailable.")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/x-www-form-urlencoded" || r.ParseForm() != nil {
		userError(w, http.StatusBadRequest, "badRequest", "Invalid OAuth login request.")
		return
	}
	input := oauthLoginInput{Server: server, Code: r.PostForm.Get("code"), State: r.PostForm.Get("state")}
	if len(r.PostForm["code"]) != 1 || len(r.PostForm["state"]) != 1 || len(input.State) != 64 || input.Code == "" || len(input.Code) > 4096 {
		userError(w, http.StatusBadRequest, "badRequest", "Invalid OAuth login request.")
		return
	}
	if _, err := hex.DecodeString(input.State); err != nil {
		userError(w, http.StatusBadRequest, "badRequest", "Invalid OAuth login request.")
		return
	}
	_, hasState := httpmiddleware.Cookie(r, h.auth.cookieName("oauth_state"))
	_, hasVerifier := httpmiddleware.Cookie(r, h.auth.cookieName("oauth_verifier"))
	if !hasState || !hasVerifier {
		// A cross-site provider POST omits Lax cookies. The continuation is a
		// same-site POST, so it can prove the original browser owns this flow.
		if r.PostForm.Has("continue") {
			userError(w, http.StatusForbidden, "oauthStateMismatch", "OAuth state mismatch.")
			return
		}
		writeOAuthContinuation(w, input)
		return
	}
	storedPath, _ := httpmiddleware.Cookie(r, h.auth.cookieName("oauth_redirect"))
	decoded, _ := url.PathUnescape(storedPath)
	path := safeReturnPath(decoded)
	if path == "" {
		path = "/"
	}
	h.completeOAuthLogin(w, r, input, h.oauth.appOrigin+path)
}

func writeOAuthContinuation(w http.ResponseWriter, input oauthLoginInput) {
	nonce := randomID()
	var page strings.Builder
	if err := oauthContinuation.Execute(&page, struct{ Code, State, Path, Nonce string }{
		input.Code, input.State, oauthFormPostPath(input.Server), nonce,
	}); err != nil {
		userError(w, http.StatusInternalServerError, "failedToCreateSession", "Could not create the session.")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'nonce-"+nonce+"'")
	_, _ = w.Write([]byte(page.String()))
}
