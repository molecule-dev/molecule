package user

import (
	"regexp"
	"strings"
	"time"
)

const DefaultAuthScheme = "Bearer"

var authSchemePattern = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

func NormalizeAuthScheme(value string) (string, bool) {
	scheme := strings.TrimSpace(value)
	if scheme == "" {
		return DefaultAuthScheme, true
	}
	if len(scheme) > 64 || !authSchemePattern.MatchString(scheme) {
		return DefaultAuthScheme, false
	}
	return scheme, true
}

func AcceptsAuthScheme(configured, received string) bool {
	return strings.EqualFold(received, DefaultAuthScheme) || strings.EqualFold(received, "Token") ||
		configured != "" && strings.EqualFold(configured, received)
}

// AuthenticatedUser identifies the user and device without exposing a cookie's JWT.
type AuthenticatedUser struct {
	UserID   string
	DeviceID string
	Source   SessionSource
}

// SessionRefreshState describes a verified session eligible for reissue.
type SessionRefreshState struct {
	AuthenticatedUser
	IssuedAt  time.Time
	ExpiresAt time.Time
}

type SessionSource string

const (
	SessionHeader SessionSource = "header"
	SessionCookie SessionSource = "cookie"
)
