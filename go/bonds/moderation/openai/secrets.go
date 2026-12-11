package openai

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists the credential needed by this classifier.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: "OPENAI_API_KEY", Required: &required,
		Description: "OpenAI API key — Create a secret key on the OpenAI platform (API keys page).",
		HelpURL:     "https://platform.openai.com/api-keys", Example: "sk-proj-..."}}
}
