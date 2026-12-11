package brave

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists the required Brave Search subscription token.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: "BRAVE_SEARCH_API_KEY", Required: &required,
		Description: "Brave Search API subscription token — subscribe at https://brave.com/search/api/ (the Search plan includes free monthly credits); the key starts with BSAV.",
		HelpURL:     "https://brave.com/search/api/", Example: "BSAV..."}}
}
