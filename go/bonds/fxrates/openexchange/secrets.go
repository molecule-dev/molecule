package openexchange

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the configured app ID without reading its value.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: "OPENEXCHANGE_APP_ID", Required: &required,
		Description: "Open Exchange Rates app ID — Sign up (free tier available) and copy your App ID.",
		HelpURL:     "https://openexchangerates.org/account/app-ids"}}
}
