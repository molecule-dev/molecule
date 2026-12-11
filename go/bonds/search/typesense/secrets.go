package typesense

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the Typesense node and API key.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: "TYPESENSE_HOST", Required: &required, Example: "localhost",
			Description: "Typesense host — Hostname of your Typesense node (Typesense Cloud or self-hosted)."},
		{Key: "TYPESENSE_API_KEY", Required: &required,
			Description: "Typesense API key — The API key you configured when launching Typesense (or from Typesense Cloud)."},
	}
}
