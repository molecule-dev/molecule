package scrypt_test

import (
	"regexp"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/password/scrypt"
	"golang.org/x/crypto/bcrypt"
)

func TestPortableScryptAndLegacyBcrypt(t *testing.T) {
	provider := scrypt.Provider{}
	const secret = "go-password-π🙂"
	const nodeHash = "$scrypt$32768$8$3$000102030405060708090a0b0c0d0e0f$3bc28de6a1c73a8b57abf1737e2446f5183bcbbcced7cfdcb95e8e45a209b260"
	if ok, err := provider.Compare(secret, nodeHash); err != nil || !ok {
		t.Fatalf("Node scrypt hash did not verify: %v", err)
	}
	if ok, err := provider.Compare(secret+"x", nodeHash); err != nil || ok {
		t.Fatalf("wrong scrypt password accepted: %v", err)
	}
	pattern := regexp.MustCompile(`^\$scrypt\$32768\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{64}$`)
	first, err := provider.Hash(secret)
	if err != nil || !pattern.MatchString(first) {
		t.Fatalf("invalid portable scrypt encoding: %v", err)
	}
	second, err := provider.Hash(secret)
	if err != nil || first == second || !pattern.MatchString(second) {
		t.Fatalf("scrypt did not use a fresh salt: %v", err)
	}
	if ok, err := provider.Compare(secret, first); err != nil || !ok {
		t.Fatalf("scrypt could not verify its own encoding: %v", err)
	}
	legacy := strings.Repeat("a", 72)
	encoded, err := bcrypt.GenerateFromPassword([]byte(legacy), 4)
	if err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{"$2a$", "$2b$", "$2y$"} {
		if ok, err := provider.Compare(legacy+"-legacy-suffix", version+string(encoded[4:])); err != nil || !ok {
			t.Fatalf("legacy %s verification failed: %v", version, err)
		}
	}
	for _, malformed := range []string{"invalid", "$2b$17$" + string(encoded[7:]), strings.Replace(nodeHash, "$32768$", "$262144$", 1)} {
		if ok, err := provider.Compare(secret, malformed); err != nil || ok {
			t.Fatalf("unexpected verification of unsupported work factor or format: %v", err)
		}
	}
}
