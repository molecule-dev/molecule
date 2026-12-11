package jev

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists this provider’s environment settings for configuration reports.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{
			Key:         "TYPESAFE_API_KEY",
			Description: "TypeSafe API key — Create an API key in your TypeSafe AI account; it is sent as a bearer token to the Jev API.",
			HelpURL:     "https://docs.typesafe.ai/api",
			Example:     "ts-...",
		},
	}
}
