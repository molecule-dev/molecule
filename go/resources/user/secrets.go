package user

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions declares the JWT signing and verification keys required by
// the user resource for boot-time configuration reports.
func SecretDefinitions() []secrets.Definition {
	reqPrivate, reqPublic := true, true
	return []secrets.Definition{
		{
			Key:         "JWT_PRIVATE_KEY",
			Description: "JWT signing key (RSA private) — RSA private key (PEM) for signing JWTs. Required when NODE_ENV=production (fails fast if unset); in development, @molecule/api-jwt self-generates key files on first boot. Auto-generated at scaffold — no manual setup needed.",
			Required:    &reqPrivate,
		},
		{
			Key:         "JWT_PUBLIC_KEY",
			Description: "JWT verification key (RSA public) — RSA public key (PEM) matching JWT_PRIVATE_KEY. Auto-generated at scaffold — no manual setup needed.",
			Required:    &reqPublic,
		},
	}
}
