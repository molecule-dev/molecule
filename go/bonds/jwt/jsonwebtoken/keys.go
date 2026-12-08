package jsonwebtoken

import (
	"context"
	"crypto/ecdsa"
	"crypto/rsa"
	"crypto/subtle"
	"os"
	"slices"
	"strings"

	native "github.com/golang-jwt/jwt/v5"
	"github.com/molecule-dev/molecule/go/core/jwt"
)

// NewFromEnv loads the selected JWT settings and app-owned key configuration.
func NewFromEnv(ctx context.Context, config Config) (*Provider, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	settings := jwt.SettingsFromEnv(nil)
	if config.Algorithm == "" {
		config.Algorithm = settings.Algorithm
	}
	if !config.Algorithm.Valid() {
		return nil, ErrAlgorithm
	}
	if config.Expiration == 0 {
		config.Expiration = settings.Expiration
	}
	if len(config.SigningKey) == 0 && len(config.VerificationKey) == 0 {
		private, public := os.Getenv("JWT_PRIVATE_KEY"), os.Getenv("JWT_PUBLIC_KEY")
		switch string(config.Algorithm[:2]) {
		case "HS":
			if private == "" && public == "" {
				private = os.Getenv("JWT_SECRET")
			}
			config.SigningKey, config.VerificationKey = []byte(private), []byte(public)
			return New(config)
		case "RS", "PS":
			if private == "" && public == "" {
				pair, err := jwt.RSAKeyPairFromEnv(ctx)
				if err != nil {
					return nil, err
				}
				private, public = string(pair.PrivateKey), string(pair.PublicKey)
			}
		}
		config.SigningKey = []byte(strings.ReplaceAll(private, `\n`, "\n"))
		config.VerificationKey = []byte(strings.ReplaceAll(public, `\n`, "\n"))
	}
	return New(config)
}

func parseKeys(method native.SigningMethod, privatePEM, publicPEM []byte) (signing, verification any, err error) {
	const maximumKeyBytes = 64 << 10
	if len(privatePEM) > maximumKeyBytes || len(publicPEM) > maximumKeyBytes || len(privatePEM) == 0 && len(publicPEM) == 0 {
		return nil, nil, ErrKey
	}
	switch selected := method.(type) {
	case *native.SigningMethodHMAC:
		if len(privatePEM) > 0 && len(privatePEM) < selected.Hash.Size() || len(publicPEM) > 0 && len(publicPEM) < selected.Hash.Size() {
			return nil, nil, ErrKey
		}
		if len(privatePEM) == 0 {
			return nil, slices.Clone(publicPEM), nil
		}
		if len(publicPEM) > 0 && subtle.ConstantTimeCompare(privatePEM, publicPEM) != 1 {
			return nil, nil, ErrKey
		}
		key := slices.Clone(privatePEM)
		return key, key, nil
	case *native.SigningMethodRSA, *native.SigningMethodRSAPSS:
		return rsaKeys(privatePEM, publicPEM)
	case *native.SigningMethodECDSA:
		return ecdsaKeys(privatePEM, publicPEM, selected.CurveBits)
	default:
		return nil, nil, ErrAlgorithm
	}
}

func rsaKeys(privatePEM, publicPEM []byte) (any, any, error) {
	var signing *rsa.PrivateKey
	var verification *rsa.PublicKey
	if len(privatePEM) > 0 {
		key, err := native.ParseRSAPrivateKeyFromPEM(privatePEM)
		if err != nil || key.N.BitLen() < 2048 || key.Validate() != nil {
			return nil, nil, ErrKey
		}
		signing, verification = key, &key.PublicKey
	}
	if len(publicPEM) > 0 {
		key, err := native.ParseRSAPublicKeyFromPEM(publicPEM)
		if err != nil || key.N.BitLen() < 2048 || verification != nil && !verification.Equal(key) {
			return nil, nil, ErrKey
		}
		verification = key
	}
	if signing == nil {
		return nil, verification, nil
	}
	return signing, verification, nil
}

func ecdsaKeys(privatePEM, publicPEM []byte, curveBits int) (any, any, error) {
	var signing *ecdsa.PrivateKey
	var verification *ecdsa.PublicKey
	if len(privatePEM) > 0 {
		key, err := native.ParseECPrivateKeyFromPEM(privatePEM)
		if err != nil || key.Curve.Params().BitSize != curveBits {
			return nil, nil, ErrKey
		}
		signing, verification = key, &key.PublicKey
	}
	if len(publicPEM) > 0 {
		key, err := native.ParseECPublicKeyFromPEM(publicPEM)
		if err != nil || key.Curve.Params().BitSize != curveBits || verification != nil && !verification.Equal(key) {
			return nil, nil, ErrKey
		}
		verification = key
	}
	if signing == nil {
		return nil, verification, nil
	}
	return signing, verification, nil
}
