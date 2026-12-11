package realtimerooms

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"strings"

	"golang.org/x/crypto/scrypt"
)

const codePrefix = "$m1$"
const saltBytes = 12
const digestBytes = 24

var codeDerivations = make(chan struct{}, 2)

func hashCode(ctx context.Context, value string) (string, error) {
	var salt [saltBytes]byte
	rand.Read(salt[:])
	digest, err := codeDigest(ctx, value, salt[:])
	if err != nil {
		return "", err
	}
	return codePrefix + base64.RawStdEncoding.EncodeToString(append(salt[:], digest...)), nil
}

func verifyCode(ctx context.Context, stored, value string) (bool, error) {
	encoded, hashed := strings.CutPrefix(stored, codePrefix)
	if !hashed {
		return subtle.ConstantTimeCompare([]byte(stored), []byte(value)) == 1, nil
	}
	decoded, err := base64.RawStdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(decoded) != saltBytes+digestBytes {
		return false, nil
	}
	digest, err := codeDigest(ctx, value, decoded[:saltBytes])
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(digest, decoded[saltBytes:]) == 1, nil
}

func codeDigest(ctx context.Context, value string, salt []byte) ([]byte, error) {
	select {
	case codeDerivations <- struct{}{}:
		defer func() { <-codeDerivations }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	result, err := scrypt.Key([]byte(value), salt, 1<<14, 8, 1, digestBytes)
	if err != nil {
		return nil, err
	}
	return result, ctx.Err()
}
