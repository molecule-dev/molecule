package apple

import "github.com/molecule-dev/molecule/go/core/secrets"

const (
	clientIDKey    = "OAUTH_APPLE_CLIENT_ID"
	teamIDKey      = "OAUTH_APPLE_TEAM_ID"
	signingIDKey   = "OAUTH_APPLE_KEY_ID"
	privateKeyName = "OAUTH_APPLE_PRIVATE_KEY"
)

// SecretDefinitions describes the registered Apple application and signing key.
func SecretDefinitions() []secrets.Definition {
	required := true
	const keySettings = "https://developer.apple.com/account/resources/authkeys/list"
	return []secrets.Definition{
		{Key: clientIDKey, Required: &required, Example: "com.example.app.signin", HelpURL: "https://developer.apple.com/account/resources/identifiers/list/serviceId",
			Description: `Apple Services ID — Apple Developer → Identifiers → create a Services ID with "Sign in with Apple" enabled.`},
		{Key: teamIDKey, Required: &required, Example: "A1B2C3D4E5", HelpURL: "https://developer.apple.com/account",
			Description: "Apple Team ID — The 10-character Team ID from your Apple Developer membership details."},
		{Key: signingIDKey, Required: &required, HelpURL: keySettings,
			Description: `Apple key ID — Create a "Sign in with Apple" key under Certificates, Identifiers & Profiles → Keys.`},
		{Key: privateKeyName, Required: &required, Example: "contents of AuthKey_ABC123DEF4.p8", HelpURL: keySettings,
			Description: "Apple private key (.p8) — Download the .p8 file when creating the key (one-time download) and paste its PEM contents."},
	}
}
