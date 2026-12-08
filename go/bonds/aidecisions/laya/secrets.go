package laya

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists this provider’s environment settings for configuration reports.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		{
			Key:         "LAYA_URL",
			Description: "Laya server URL — The base URL of your laya-serve host (pip install \"laya[serve]\" && laya-serve, or the Docker image). Defaults to http://localhost:8000.",
			HelpURL:     "https://github.com/NandhaKishorM/laya/blob/main/docs/http-api.md",
			Required:    &optional,
			Example:     "http://localhost:8000",
		},
		{
			Key:         "LAYA_API_KEY",
			Description: "Laya server API key — The bearer token your laya-serve host requires, if you set LAYA_API_KEY on the server.",
			HelpURL:     "https://github.com/NandhaKishorM/laya/blob/main/docs/http-api.md",
			Required:    &optional,
			Example:     "a-long-random-string",
		},
	}
}
