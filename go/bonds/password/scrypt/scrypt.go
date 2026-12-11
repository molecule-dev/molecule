// Package scrypt creates Molecule scrypt hashes and verifies supported bcrypt accounts.
package scrypt

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/core/password"
	"golang.org/x/crypto/scrypt"
)

const (
	n         = 1 << 15
	r         = 8
	p         = 3
	keyBytes  = 32
	saltBytes = 16
	prefix    = "$scrypt$32768$8$3$"
)

var (
	scryptEncoding = regexp.MustCompile(`^\$scrypt\$32768\$8\$3\$([0-9a-f]{32})\$([0-9a-f]{64})$`)
	// Each derivation uses at least 32 MiB. Limit aggregate memory across providers.
	derivations = make(chan struct{}, 2)
)

// Provider uses the portable scrypt profile with no configurable work factor.
type Provider struct{}

var _ password.CredentialPolicy = Provider{}

// MaxPasswordBytes allows 1,024 UTF-16 code units for scrypt accounts.
func (Provider) MaxPasswordBytes(hash string) int {
	if hash != "" && !strings.HasPrefix(hash, prefix) {
		return bcrypt.MaxPasswordBytes
	}
	return 3 * 1024
}

// DummyHash returns a comparison fixture with the normal scrypt work factor.
func (Provider) DummyHash() string {
	return prefix + "00000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000"
}

func (Provider) Hash(plain string) (string, error) {
	var salt [saltBytes]byte
	rand.Read(salt[:])
	key, err := derive(plain, salt[:])
	if err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(salt[:]) + "$" + hex.EncodeToString(key), nil
}

func (Provider) Compare(plain, encoded string) (bool, error) {
	if match := scryptEncoding.FindStringSubmatch(encoded); match != nil {
		salt, _ := hex.DecodeString(match[1])
		expected, _ := hex.DecodeString(match[2])
		key, err := derive(plain, salt)
		if err != nil {
			return false, err
		}
		return subtle.ConstantTimeCompare(key, expected) == 1, nil
	}
	return (bcrypt.Provider{}).Compare(plain, encoded)
}

func derive(plain string, salt []byte) ([]byte, error) {
	derivations <- struct{}{}
	defer func() { <-derivations }()
	return scrypt.Key([]byte(plain), salt, n, r, p, keyBytes)
}
