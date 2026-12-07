// Package bcrypt implements Molecule password hashing with bcrypt.
package bcrypt

import (
	"errors"
	"fmt"

	"golang.org/x/crypto/bcrypt"

	"github.com/molecule-dev/molecule/go/core/password"
)

// Provider stores salted bcrypt hashes compatible with the TypeScript bond.
type Provider struct{ cost int }

var _ password.Provider = Provider{}

// New constructs a provider with a configurable cost. Zero selects 12.
func New(cost int) (Provider, error) {
	if cost == 0 {
		cost = 12
	}
	if cost < 4 || cost > 16 {
		return Provider{}, fmt.Errorf("bcrypt: cost must be from 4 to 16")
	}
	return Provider{cost: cost}, nil
}

// Hash applies bcrypt with a new randomly generated salt.
func (p Provider) Hash(plain string) (string, error) {
	if p.cost == 0 {
		p.cost = 12
	}
	encoded, err := bcrypt.GenerateFromPassword([]byte(plain), p.cost)
	return string(encoded), err
}

// Compare checks a password against a stored bcrypt hash.
func (p Provider) Compare(plain, hash string) (bool, error) {
	if len(plain) > 72 {
		return false, nil
	}
	err := bcrypt.CompareHashAndPassword([]byte(hash), []byte(plain))
	switch {
	case err == nil:
		return true, nil
	case errors.Is(err, bcrypt.ErrMismatchedHashAndPassword), errors.Is(err, bcrypt.ErrHashTooShort):
		return false, nil
	default:
		var prefix bcrypt.InvalidHashPrefixError
		var version bcrypt.HashVersionTooNewError
		var cost bcrypt.InvalidCostError
		if errors.As(err, &prefix) || errors.As(err, &version) || errors.As(err, &cost) {
			return false, nil
		}
		return false, err
	}
}
