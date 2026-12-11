package jeff

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists this provider’s environment settings for configuration reports.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		{
			Key:         "JEFF_URL",
			Description: "Jeff server URL — The base URL of your jeff-serve host (clone github.com/firelex/jeff, uv sync, download a checkpoint, then JEFF_CHECKPOINT=<dir> uv run jeff-serve). Defaults to http://localhost:8000.",
			HelpURL:     "https://github.com/firelex/jeff#readme",
			Required:    &optional,
			Example:     "http://localhost:8000",
		},
		{
			Key:         "JEFF_API_KEY",
			Description: "Jeff server API key — The bearer token your jeff-serve host requires, if you set JEFF_API_KEY on the server.",
			HelpURL:     "https://github.com/firelex/jeff#readme",
			Required:    &optional,
			Example:     "a-long-random-string",
		},
	}
}
