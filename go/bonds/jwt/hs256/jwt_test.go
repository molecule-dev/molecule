package hs256_test

import (
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/jwt/hs256"
	"github.com/molecule-dev/molecule/go/core/jwt"
)

func TestJWTContract(t *testing.T) {
	if _, err := hs256.New("short"); err == nil {
		t.Fatal("short JWT signing key accepted")
	}
	provider, err := hs256.New(strings.Repeat("a", 48))
	if err != nil {
		t.Fatal(err)
	}
	wrongKey, err := hs256.New(strings.Repeat("b", 48))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_750_000_001, 0).UTC()
	session := jwt.Claims{UserID: "go-user", DeviceID: "go-device", IssuedAt: now, ExpiresAt: now.Add(time.Hour)}
	signed, err := provider.Sign(session)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := provider.Verify(signed, now)
	if err != nil || verified.UserID != session.UserID || verified.DeviceID != session.DeviceID ||
		!verified.IssuedAt.Equal(session.IssuedAt) || !verified.ExpiresAt.Equal(session.ExpiresAt) {
		t.Fatal("signed session failed to verify or lost claims")
	}
	if _, err = wrongKey.Verify(signed, now); err == nil {
		t.Fatal("invalid signature accepted")
	}
	if _, err = provider.Verify(signed, session.ExpiresAt); err == nil {
		t.Fatal("expired token accepted")
	}
	if _, err = provider.Verify(signed, now.Add(-time.Second)); err == nil {
		t.Fatal("future token accepted")
	}
	applicationToken, err := provider.ClaimsProvider().Sign(jwt.Payload{
		"userId": session.UserID, "deviceId": session.DeviceID, "iat": session.IssuedAt.Unix(), "exp": session.ExpiresAt.Unix(),
		"isAdmin": "true", "role": 9, "permissions": []any{"roomType:manage", 42},
	})
	if err != nil {
		t.Fatal(err)
	}
	applicationClaims, err := provider.Verify(applicationToken, now)
	if err != nil || !applicationClaims.Authorization.AllowsAdministration("roomType:manage") || applicationClaims.Authorization.AllowsAdministration("go-other:manage") {
		t.Fatal("application session privileges were lost or interpreted beyond their signed scope")
	}
}

func TestHS256SessionAndOAuthClaimsParity(t *testing.T) {
	provider, err := hs256.New(strings.Repeat("k", 48))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)

	// Empty optional session/OAuth claims must be omitted from the JWT payload.
	minimalToken, err := provider.Sign(jwt.Claims{
		UserID:    "go-user",
		DeviceID:  "go-device",
		IssuedAt:  now,
		ExpiresAt: now.Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	minimalPayload, err := provider.ClaimsProvider().Verify(minimalToken)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "oauthServer", "oauthId"} {
		if _, exists := minimalPayload[key]; exists {
			t.Fatalf("expected optional claim %q to be omitted from minimal token payload", key)
		}
	}

	// Populated id, oauthServer, and oauthId must round-trip cleanly through Sign and Verify.
	oauthSession := jwt.Claims{
		ID:          "sess-123",
		UserID:      "go-user",
		DeviceID:    "go-device",
		OAuthServer: "google",
		OAuthID:     "google-sub-99",
		IssuedAt:    now,
		ExpiresAt:   now.Add(time.Hour),
	}
	signed, err := provider.Sign(oauthSession)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := provider.ClaimsProvider().Verify(signed)
	if err != nil {
		t.Fatal(err)
	}
	if payload["id"] != "sess-123" || payload["oauthServer"] != "google" || payload["oauthId"] != "google-sub-99" {
		t.Fatalf("unexpected wire payload for OAuth session: %+v", payload)
	}
	if _, hasJTI := payload["jti"]; hasJTI {
		t.Fatalf("session id leaked into jti claim: %+v", payload)
	}
	verified, err := provider.Verify(signed, now)
	if err != nil {
		t.Fatal(err)
	}
	if verified.ID != "sess-123" || verified.OAuthServer != "google" || verified.OAuthID != "google-sub-99" ||
		verified.UserID != "go-user" || verified.DeviceID != "go-device" {
		t.Fatalf("verified claims did not preserve session/OAuth fields: %+v", verified)
	}

	// Non-string wire values for optional claims are ignored safely instead of panicking or failing.
	weirdToken, err := provider.ClaimsProvider().Sign(jwt.Payload{
		"userId":      "go-user",
		"deviceId":    "go-device",
		"iat":         now.Unix(),
		"exp":         now.Add(time.Hour).Unix(),
		"id":          123,
		"oauthServer": true,
		"oauthId":     []string{"bad"},
	})
	if err != nil {
		t.Fatal(err)
	}
	weirdClaims, err := provider.Verify(weirdToken, now)
	if err != nil {
		t.Fatalf("unexpected error for non-string optional claims: %v", err)
	}
	if weirdClaims.ID != "" || weirdClaims.OAuthServer != "" || weirdClaims.OAuthID != "" {
		t.Fatalf("non-string optional claims were not ignored: %+v", weirdClaims)
	}
}
