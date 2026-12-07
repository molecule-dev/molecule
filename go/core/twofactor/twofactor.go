// Package twofactor defines two-factor enrollment and verification.
package twofactor

import "time"

// Category is the two-factor provider bond category.
const Category = "two-factor"

// URLs holds the authenticator URI and its QR image data URL.
type URLs struct {
	KeyURL     string `json:"keyUrl"`
	QRImageURL string `json:"QRImageUrl"`
}

// Result identifies the consumed time step of an accepted challenge.
type Result struct {
	Valid    bool
	TimeStep int64
}

// Provider enrolls and verifies two-factor codes. Verify accepts only a step
// newer than after, so the caller can persist it atomically to prevent replay.
type Provider interface {
	GenerateSecret() string
	URLs(service, user, secret string) (URLs, error)
	Verify(secret, code string, now time.Time, after int64) Result
}
