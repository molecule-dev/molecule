package molecule

import "github.com/molecule-dev/molecule/go/core/secrets"

const apiKeyName = "MOLECULE_API_KEY"

// SecretDefinitions describes the project key used for hosted embeddings.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: apiKeyName, Required: &required,
		Description: "molecule.dev project API key — Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
		HelpURL:     "https://www.molecule.dev", Example: "mk_..."}}
}
