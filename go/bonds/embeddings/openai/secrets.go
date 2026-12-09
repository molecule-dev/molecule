package openai

import "github.com/molecule-dev/molecule/go/core/secrets"

const apiKeyName = "OPENAI_API_KEY"

// SecretDefinitions lists the credential needed for the embeddings API.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: apiKeyName, Required: &required,
		Description: "OpenAI API key — Create a secret key on the OpenAI platform (API keys page).",
		HelpURL:     "https://platform.openai.com/api-keys", Example: "sk-proj-..."}}
}

func missingKey() error {
	service := secrets.New(nil)
	_ = service.Register(SecretDefinitions()...)
	return service.NotConfigured(apiKeyName, "OpenAI embeddings")
}
