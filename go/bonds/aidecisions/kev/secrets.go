package kev

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists this provider’s environment settings for configuration reports.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		{
			Key:         "KEV_URL",
			Description: "Kev server URL — The base URL of your kev.serve host (clone github.com/jaredpalmer/kev, uv sync --extra serve, then uv run --extra serve python -m kev.serve --run jaredpalmer/kev-4b@v1.0). Defaults to http://localhost:8008.",
			HelpURL:     "https://github.com/jaredpalmer/kev#readme",
			Required:    &optional,
			Example:     "http://localhost:8008",
		},
		{
			Key:         "KEV_API_KEY",
			Description: "Kev server API key — The bearer token your kev.serve host requires, if you set KEV_API_KEY on the server.",
			HelpURL:     "https://github.com/jaredpalmer/kev#readme",
			Required:    &optional,
			Example:     "a-long-random-string",
		},
	}
}
