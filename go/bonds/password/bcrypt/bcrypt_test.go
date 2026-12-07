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
	if err != nil {
		t.Fatal(err)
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
