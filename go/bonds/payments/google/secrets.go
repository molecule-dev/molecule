package google

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions returns the Google Play IAP configuration declarations for an application registry.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{
			Key:         "GOOGLE_API_SERVICE_KEY_OBJECT",
			Description: "Google service account key (JSON) — Create a service account with Android Publisher access in Google Cloud Console, create a JSON key, and paste the full JSON.",
			HelpURL:     "https://console.cloud.google.com/iam-admin/serviceaccounts",
			Required:    &required,
			Example:     `{"type":"service_account",...}`,
		},
		{
			Key:         "GOOGLE_PLAY_PACKAGE_NAME",
			Description: "Google Play package name — Your Android application ID as published on Google Play (used to verify purchases).",
			Required:    &required,
			Example:     "com.example.app",
		},
	}
}
