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
