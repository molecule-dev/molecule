package relay

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the platform settings for authenticated egress.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: "MOLECULE_EGRESS_RELAY_URL", Required: &required,
			Description: "molecule.dev egress relay endpoint — outbound HTTP from a runtime that cannot dial out (e.g. a server running in the browser) is sent here.",
			HelpURL:     "https://www.molecule.dev/packages/api-http-relay", Example: "https://api.molecule.dev/api/egress-relay"},
		{Key: "MOLECULE_EGRESS_CREDENTIAL", Required: &required,
			Description: "Project egress credential (<projectId>:<mac>) minted by the molecule.dev platform for this sandbox; the relay applies the project egress allowlist under it.",
			HelpURL:     "https://www.molecule.dev/packages/api-http-relay", Example: "<projectId>:<mac>"},
	}
}
