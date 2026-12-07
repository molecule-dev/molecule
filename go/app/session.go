package app

import (
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

const sessionLifetime = 7 * 24 * time.Hour

type claims struct {
	UserID   string `json:"userId"`
	DeviceID string `json:"deviceId"`
	jwt.RegisteredClaims
}

type identity struct {
	claims
	headerToken string
}

type sessions struct {
	store               store
	key                 []byte
	clock               func() time.Time
	origins             httpmiddleware.OriginPolicy
	secure, partitioned bool
}

type authenticatedHandler func(http.ResponseWriter, *http.Request, identity)

func (s sessions) require(next authenticatedHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		session, ok := s.authenticate(r)
		if !ok {
			unauthorized(w)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Path != "/users/logout" && r.URL.Path != "/api/users/logout" &&
			s.clock().Sub(session.IssuedAt.Time) >= 30*time.Minute {
			if token, err := s.issue(w, session.UserID, session.DeviceID); err == nil && session.headerToken != "" {
				session.headerToken = token
			}
		}
		next(w, r, session)
	}
}

func (s sessions) self(next authenticatedHandler) http.HandlerFunc {
	return s.require(func(w http.ResponseWriter, r *http.Request, session identity) {
		if chi.URLParam(r, "id") != session.UserID {
			unauthorized(w)
			return
		}
		next(w, r, session)
	})
}

func (s sessions) authenticate(r *http.Request) (identity, bool) {
	values := r.Header.Values("Authorization")
	var token, headerToken string
	if len(values) > 0 {
		if len(values) != 1 {
			return identity{}, false
		}
		parts := strings.Fields(values[0])
		if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
			return identity{}, false
		}
		token, headerToken = parts[1], parts[1]
	} else if s.allowCookie(r) {
		token, _ = httpmiddleware.Cookie(r, s.cookieName("token"))
	}
	if token == "" || len(token) > 4096 {
		return identity{}, false
	}
	value := claims{}
	parsed, err := jwt.ParseWithClaims(token, &value, func(_ *jwt.Token) (any, error) {
		return s.key, nil
	}, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired(), jwt.WithIssuedAt(), jwt.WithTimeFunc(s.clock))
	if err != nil || !parsed.Valid || value.UserID == "" || value.DeviceID == "" || value.IssuedAt == nil {
		return identity{}, false
	}
	active, err := s.store.activeDevice(r.Context(), value.UserID, value.DeviceID)
	if err != nil || !active {
		return identity{}, false
	}
	return identity{value, headerToken}, true
}

func (s sessions) allowCookie(r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
		return true
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		return s.origins.Allows(r, origin)
	}
	site := r.Header.Get("Sec-Fetch-Site")
	return site == "" || site == "same-origin" || site == "none"
}

func (s sessions) issue(w http.ResponseWriter, userID, deviceID string) (string, error) {
	now := s.clock()
	value := claims{
		UserID: userID, DeviceID: deviceID,
		RegisteredClaims: jwt.RegisteredClaims{
			IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(sessionLifetime)),
		},
	}
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, value).SignedString(s.key)
	if err != nil {
		return "", err
	}
	w.Header().Set("Authorization", "Bearer "+token)
	w.Header().Set("Cache-Control", "no-store")
	s.cookie(w, s.cookieName("token"), token, true, int(sessionLifetime.Seconds()))
	s.cookie(w, s.cookieName("sessionId"), deviceID, true, int(sessionLifetime.Seconds()))
	s.cookie(w, "mol_auth", "1", false, int(sessionLifetime.Seconds()))
	return token, nil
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
	for _, name := range []string{"token", "sessionId"} {
		s.cookie(w, s.cookieName(name), "", true, -1)
		if s.secure {
			http.SetCookie(w, &http.Cookie{Name: name, Path: "/", MaxAge: -1, HttpOnly: true})
		}
	}
	s.cookie(w, "mol_auth", "", false, -1)
	w.Header().Del("Authorization")
}

func unauthorized(w http.ResponseWriter) {
	httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
}
