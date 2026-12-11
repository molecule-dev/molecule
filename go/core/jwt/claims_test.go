package jwt_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/jwt"
)

func TestClaimsSessionAndOAuthFieldsJSON(t *testing.T) {
	now := time.Unix(1_750_000_001, 0).UTC()

	minimal := jwt.Claims{
		UserID:    "user-1",
		DeviceID:  "device-1",
		IssuedAt:  now,
		ExpiresAt: now.Add(time.Hour),
	}
	encodedMinimal, err := json.Marshal(minimal)
	if err != nil {
		t.Fatal(err)
	}
	var minimalMap map[string]any
	if err := json.Unmarshal(encodedMinimal, &minimalMap); err != nil {
		t.Fatal(err)
	}
	for _, omitted := range []string{"id", "oauthServer", "oauthId"} {
		if _, present := minimalMap[omitted]; present {
			t.Fatalf("expected %q to be omitted when empty, got %s", omitted, encodedMinimal)
		}
	}

	full := jwt.Claims{
		ID:          "session-1",
		UserID:      "user-1",
		DeviceID:    "device-1",
		OAuthServer: "github",
		OAuthID:     "gh-42",
		IssuedAt:    now,
		ExpiresAt:   now.Add(time.Hour),
	}
	encodedFull, err := json.Marshal(full)
	if err != nil {
		t.Fatal(err)
	}
	var decoded jwt.Claims
	if err := json.Unmarshal(encodedFull, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.ID != full.ID || decoded.OAuthServer != full.OAuthServer || decoded.OAuthID != full.OAuthID {
		t.Fatalf("session/OAuth claims did not round-trip: got %+v", decoded)
	}
	var fullMap map[string]any
	if err := json.Unmarshal(encodedFull, &fullMap); err != nil {
		t.Fatal(err)
	}
	if fullMap["id"] != "session-1" || fullMap["oauthServer"] != "github" || fullMap["oauthId"] != "gh-42" {
		t.Fatalf("unexpected JSON claim keys: %s", encodedFull)
	}
}
