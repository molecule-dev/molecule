package google

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the application credentials used to refresh Calendar access.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "OAUTH_GOOGLE_CLIENT_ID", Description: "Google OAuth client ID from the Google Cloud Console. Register the app's OAuth redirect URI.",
			HelpURL: "https://console.cloud.google.com/apis/credentials", Example: "1234567890-abc.apps.googleusercontent.com"},
		{Key: "OAUTH_GOOGLE_CLIENT_SECRET", Description: "Google OAuth client secret from the same Google Cloud OAuth application.",
			HelpURL: "https://console.cloud.google.com/apis/credentials"},
	}
}
