package runpod

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions declares the RunPod API credential.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{
		Key: "RUNPOD_API_KEY", Description: "RunPod API key — Manages templates and serverless endpoints, and authorizes calls to them (Settings → API Keys). Workers stop when the account balance reaches $0.",
		HelpURL: "https://www.console.runpod.io/user/settings", Required: new(true), Example: "rpa_XXXXXXXXXXXXXXXXXXXXXXXX",
	}}
}
