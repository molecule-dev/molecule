package oauthwire

import (
	"crypto/rsa"
	"encoding/base64"
	"math/big"
)

// RSAPublicKey parses bounded unsigned base64url JWK fields for a signing key.
func RSAPublicKey(modulus, exponent string) (*rsa.PublicKey, bool) {
	if len(modulus) > 1400 || len(exponent) > 8 {
		return nil, false
	}
	n, nErr := base64.RawURLEncoding.DecodeString(modulus)
	e, eErr := base64.RawURLEncoding.DecodeString(exponent)
	if nErr != nil || eErr != nil || len(e) == 0 || len(e) > 4 {
		return nil, false
	}
	m := new(big.Int).SetBytes(n)
	power := new(big.Int).SetBytes(e).Int64()
	if m.BitLen() < 2048 || m.BitLen() > 8192 || m.Bit(0) == 0 || power <= 1 || power%2 == 0 || power > 2147483647 {
		return nil, false
	}
	return &rsa.PublicKey{N: m, E: int(power)}, true
}
