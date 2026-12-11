package app

import (
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

const sessionLifetime = 7 * 24 * time.Hour

type identity struct {
	jwt.Claims
	headerToken string
}

func (i identity) authenticatedUser() userresource.AuthenticatedUser {
	source := userresource.SessionCookie
	if i.headerToken != "" {
		source = userresource.SessionHeader
	}
	return userresource.AuthenticatedUser{UserID: i.UserID, DeviceID: i.DeviceID, Source: source}
}

type sessions struct {
	store               store
	tokens              jwt.Provider
	clock               func() time.Time
	origins             httpmiddleware.OriginPolicy
	scheme              string
	useCookies          *bool
	secure, partitioned bool
	honoContract        bool
	refreshAge          time.Duration
	refreshPolicy       func(userresource.SessionRefreshState, *http.Request) bool
}

type authenticatedHandler func(http.ResponseWriter, *http.Request, identity)

func (s sessions) require(next authenticatedHandler) http.HandlerFunc {
	return s.requireWithError(next, s.rejectUnauthorized)
}

func (s sessions) requireWithError(next authenticatedHandler, reject func(http.ResponseWriter)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		session, ok := s.authenticateAndRefresh(w, r)
		if !ok {
			reject(w)
			return
		}
		next(w, r, session)
	}
}

func (s sessions) authenticateAndRefresh(w http.ResponseWriter, r *http.Request) (identity, bool) {
	session, ok := s.authenticate(r)
	if !ok {
		return identity{}, false
	}
	w.Header().Set("Cache-Control", "no-store")
	// Application-signed authorization expires with the presented token.
	if session.Authorization == nil && r.URL.Path != "/users/logout" && r.URL.Path != "/api/users/logout" &&
		s.clock().Sub(session.IssuedAt) > s.refreshAge && s.canRefresh(session, r) &&
		s.store.devicesService.UpdateLastSeen(r.Context(), session.DeviceID) == nil {
		if token, err := s.issue(w, session.UserID, session.DeviceID); err == nil && session.headerToken != "" {
			session.headerToken = token
		}
	}
	return session, true
}

func (s sessions) canRefresh(session identity, request *http.Request) (allowed bool) {
	if s.refreshPolicy == nil {
		return true
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	return s.refreshPolicy(userresource.SessionRefreshState{AuthenticatedUser: session.authenticatedUser(),
		IssuedAt: session.IssuedAt, ExpiresAt: session.ExpiresAt}, request)
}

func (s sessions) self(next authenticatedHandler) http.HandlerFunc {
	return s.require(func(w http.ResponseWriter, r *http.Request, session identity) {
		if chi.URLParam(r, "id") != session.UserID {
			s.rejectUnauthorized(w)
			return
		}
		next(w, r, session)
	})
}

func (s sessions) rejectUnauthorized(w http.ResponseWriter) {
	if !s.honoContract {
		unauthorized(w)
		return
	}
	for _, key := range []string{"Authorization", "Set-Cookie", "Content-Length"} {
		w.Header().Del(key)
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusUnauthorized)
	_, _ = io.WriteString(w, "Unauthorized.")
}

func (s sessions) authenticate(r *http.Request) (identity, bool) {
	values := r.Header.Values("Authorization")
	var token, headerToken string
	if len(values) > 0 {
		if len(values) != 1 {
			return identity{}, false
		}
		parts := strings.Fields(values[0])
		if len(parts) != 2 || !userresource.AcceptsAuthScheme(s.scheme, parts[0]) {
			return identity{}, false
		}
		token, headerToken = parts[1], parts[1]
	} else if s.allowCookie(r) {
		token, _ = httpmiddleware.Cookie(r, s.cookieName("token"))
	}
	if token == "" || len(token) > 4096 {
		return identity{}, false
	}
	value, err := s.tokens.Verify(token, s.clock())
	if err != nil {
		return identity{}, false
	}
	active, err := s.store.activeDevice(r.Context(), value.UserID, value.DeviceID)
	if err != nil || !active {
		return identity{}, false
	}
	return identity{value, headerToken}, true
}

func (s sessions) allowCookie(r *http.Request) bool {
	if !s.cookiesEnabled() {
		return false
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
		return true
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		return s.origins.Allows(r, origin)
	}
	site := r.Header.Get("Sec-Fetch-Site")
	return site == "" || site == "same-origin" || site == "none"
}

func (s sessions) cookiesEnabled() bool {
	if s.useCookies != nil {
		return *s.useCookies
	}
	return s.scheme == "" || strings.EqualFold(s.scheme, userresource.DefaultAuthScheme)
}

func (s sessions) issue(w http.ResponseWriter, userID, deviceID string) (string, error) {
	token, err := s.sign(userID, deviceID)
	if err != nil {
		return "", err
	}
	s.write(w, token, deviceID)
	return token, nil
}

func (s sessions) sign(userID, deviceID string) (string, error) {
	now := s.clock()
	return s.tokens.Sign(jwt.Claims{
		UserID: userID, DeviceID: deviceID, IssuedAt: now, ExpiresAt: now.Add(sessionLifetime),
	})
}

func (s sessions) write(w http.ResponseWriter, token, deviceID string) {
	if w == nil {
		return
	}
	scheme := s.scheme
	if scheme == "" {
		scheme = userresource.DefaultAuthScheme
	}
	w.Header().Set("Authorization", scheme+" "+token)
	w.Header().Set("Cache-Control", "no-store")
	if !s.cookiesEnabled() {
		return
	}
	s.cookie(w, s.cookieName("token"), token, true, int(sessionLifetime.Seconds()))
	s.cookie(w, s.cookieName("sessionId"), deviceID, true, int(sessionLifetime.Seconds()))
	s.cookie(w, "mol_auth", "1", false, int(sessionLifetime.Seconds()))
}

func (s sessions) cookieName(base string) string {
	if s.secure {
		return "__Host-" + base
	}
	return base
}

func (s sessions) cookie(w http.ResponseWriter, name, value string, httpOnly bool, age int) {
	sameSite := http.SameSiteLaxMode
	if s.partitioned {
		sameSite = http.SameSiteNoneMode
	}
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: value, Path: "/", MaxAge: age,
		HttpOnly: httpOnly, Secure: s.secure, SameSite: sameSite, Partitioned: s.partitioned,
	})
}

func (s sessions) clear(w http.ResponseWriter) {
	w.Header().Del("Authorization")
	if !s.cookiesEnabled() {
		return
	}
	for _, name := range []string{"token", "sessionId"} {
		s.cookie(w, s.cookieName(name), "", true, -1)
		if s.secure {
			http.SetCookie(w, &http.Cookie{Name: name, Path: "/", MaxAge: -1, HttpOnly: true})
		}
	}
	s.cookie(w, "mol_auth", "", false, -1)
}

func unauthorized(w http.ResponseWriter) {
	httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
}
