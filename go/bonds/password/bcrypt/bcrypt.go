// Package bcrypt implements Molecule password hashing with bcrypt.
package bcrypt

import (
	"fmt"
	"os"
	"regexp"

	"golang.org/x/crypto/bcrypt"

	"github.com/molecule-dev/molecule/go/core/password"
)

// Provider stores salted bcrypt hashes compatible with the TypeScript bond.
type Provider struct{ cost int }

// MaxPasswordBytes is the number of password bytes bcrypt can verify.
const MaxPasswordBytes = 72

var _ password.CostProvider = Provider{}

var storedHash = regexp.MustCompile(`^\$2[aby]\$(?:0[4-9]|1[0-6])\$[./A-Za-z0-9]{53}$`)

// New constructs a provider with a configurable cost. Zero reads SALT_ROUNDS.
func New(cost int) (Provider, error) {
	if cost == 0 {
		cost = password.DefaultBcryptCost(os.Getenv("SALT_ROUNDS"))
	}
	if cost < 4 || cost > 16 {
		return Provider{}, fmt.Errorf("bcrypt: cost must be from 4 to 16")
	}
	return Provider{cost: cost}, nil
}

// Hash applies bcrypt with a new randomly generated salt.
func (p Provider) Hash(plain string) (string, error) {
	if p.cost == 0 {
		p.cost = password.DefaultBcryptCost(os.Getenv("SALT_ROUNDS"))
	}
	return p.HashWithCost(plain, p.cost)
}

// HashWithCost applies bcrypt using the supplied work factor and a fresh salt.
func (Provider) HashWithCost(plain string, cost int) (string, error) {
	if cost < 4 || cost > 16 {
		return "", fmt.Errorf("bcrypt: cost must be from 4 to 16")
	}
	encoded, err := bcrypt.GenerateFromPassword([]byte(plain), cost)
	if err != nil {
		return "", err
	}
	// Go and the TypeScript bond use the same corrected bcrypt algorithm.
	// Write the TypeScript bond's $2b$ version marker for interoperability.
	encoded[2] = 'b'
	return string(encoded), nil
}

// Compare checks a hash using bcrypt's legacy 72-byte verification semantics.
func (Provider) Compare(plain, hash string) (bool, error) {
	if !storedHash.MatchString(hash) {
		return false, nil
	}
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(plain[:min(len(plain), MaxPasswordBytes)])) == nil, nil
}
