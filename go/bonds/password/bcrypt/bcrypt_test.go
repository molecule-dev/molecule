package bcrypt_test

import (
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
)

func TestPasswordContract(t *testing.T) {
	provider, err := bcrypt.New(4)
	if err != nil {
		t.Fatal(err)
	}
	first, err := provider.Hash("go-example-password")
	if err != nil || !strings.HasPrefix(first, "$2b$04$") {
		t.Fatalf("incorrect bcrypt format: %v", err)
	}
	second, err := provider.Hash("go-example-password")
	if err != nil || first == second {
		t.Fatal("hashes should use distinct salts")
	}
	if ok, err := provider.Compare("go-example-password", first); err != nil || !ok {
		t.Fatal("correct password did not verify")
	}
	for _, password := range []string{"wrong-password", strings.Repeat("ø", 37)} {
		if ok, err := provider.Compare(password, first); err != nil || ok {
			t.Fatal("unexpected password match")
		}
	}
	if _, err := provider.Hash(strings.Repeat("ø", 37)); err == nil {
		t.Fatal("bcrypt accepted input over 72 bytes")
	}
	if _, err := bcrypt.New(17); err == nil {
		t.Fatal("invalid cost accepted")
	}
}

func TestBcryptTypeScriptCompatibility(t *testing.T) {
	provider := bcrypt.Provider{}
	// Fixtures generated with the TypeScript bond's pinned bcryptjs 3.0.3.
	fixtures := []struct{ plain, encoded string }{
		{"go-fixture-pässwörd-🔒✨", "$2b$04$R9h/cIPz0gi.URNNX3kh2OOH/GNU1GNUuu/dML1haT7r8SVgd9HwG"},
		{"go-legacy-password", "$2a$04$R9h/cIPz0gi.URNNX3kh2ORUoJPx2IQSjtBvAAxyfOba7ECk5QaHK"},
		{strings.Repeat("a", 72) + "-legacy", "$2b$04$R9h/cIPz0gi.URNNX3kh2OEtdKdmundBI9FuDbv8vrL6v788scpgC"},
	}
	for _, fixture := range fixtures {
		if match, err := provider.Compare(fixture.plain, fixture.encoded); err != nil || !match {
			t.Fatalf("TypeScript fixture did not verify: %v", err)
		}
		if match, err := provider.Compare("go-failing-password", fixture.encoded); err != nil || match {
			t.Fatalf("invalid password was accepted: %v", err)
		}
	}
	for _, invalid := range []string{"", "invalid", strings.Replace(fixtures[0].encoded, "$04$", "$31$", 1)} {
		if match, err := provider.Compare(fixtures[0].plain, invalid); err != nil || match {
			t.Fatalf("invalid hash did not fail cleanly: %v", err)
		}
	}
	if _, err := provider.HashWithCost(strings.Repeat("🔒", 19), 4); err == nil {
		t.Fatal("bcrypt accepted input over 72 UTF-8 bytes")
	}
	for _, invalid := range []int{0, 3, 17} {
		if _, err := provider.HashWithCost("go-example-password", invalid); err == nil {
			t.Fatal("bcrypt accepted an invalid explicit work factor")
		}
	}
	t.Setenv("SALT_ROUNDS", "4")
	if hash, err := provider.Hash("go-example-password"); err != nil || !strings.HasPrefix(hash, "$2b$10$") {
		t.Fatalf("environment cost was not clamped: %v", err)
	}
}
