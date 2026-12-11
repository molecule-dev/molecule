package apple

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions returns the App Store IAP configuration declarations for an application registry.
func SecretDefinitions() []secrets.Definition {
	required := true
	optional := false
	return []secrets.Definition{
		{
			Key:         "APPLE_SHARED_SECRET",
			Description: "Apple app-specific shared secret — App Store Connect → your app → App Information → App-Specific Shared Secret (for receipt validation).",
			HelpURL:     "https://appstoreconnect.apple.com/",
			Required:    &required,
		},
		{
			Key:         "APPLE_IAP_BUNDLE_ID",
			Description: "App Store bundle ID — Required to accept signed App Store Server Notifications V2.",
			Required:    &optional,
		},
	}
}
