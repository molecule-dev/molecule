package interndecision

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists this provider’s environment settings for configuration reports.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		{
			Key:         "INTERN_DECISION_URL",
			Description: "Intern-Decision server URL — The base URL of your Intern-Decision service (clone github.com/internlm/Intern-Decision, pip install -r requirements-inference.txt, set MODEL_CHECKPOINT, then bash scripts/demo.sh), or of an authenticating proxy in front of it. Defaults to http://127.0.0.1:7860.",
			HelpURL:     "https://github.com/internlm/Intern-Decision#readme",
			Required:    &optional,
			Example:     "http://127.0.0.1:7860",
		},
		{
			Key:         "INTERN_DECISION_API_KEY",
			Description: "Intern-Decision proxy API key — The bearer token your authenticating proxy in front of the Intern-Decision service requires. The service itself has no authentication.",
			HelpURL:     "https://github.com/internlm/Intern-Decision#readme",
			Required:    &optional,
			Example:     "a-long-random-string",
		},
	}
}
