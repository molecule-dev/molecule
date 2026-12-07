// Package jwt defines creation and verification of signed JSON Web Tokens.
package jwt

import "time"

// Category is the JWT provider bond category.
const Category = "jwt"

// Claims holds device-bound identity and standard JWT times.
type Claims struct {
	UserID    string
	DeviceID  string
	IssuedAt  time.Time
	ExpiresAt time.Time
}

// Provider signs and validates Molecule device sessions.
type Provider interface {
	Sign(Claims) (string, error)
	Verify(token string, now time.Time) (Claims, error)
}
