package koyeb

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions declares the organization credential required by Koyeb.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{
		Key: "KOYEB_API_TOKEN", Description: "Koyeb API token — An organization API token (Settings → API). GPU instances need a paid plan and a card on file.",
		HelpURL: "https://app.koyeb.com/user/settings/api", Required: new(true), Example: "koyeb-api-token",
	}}
}
