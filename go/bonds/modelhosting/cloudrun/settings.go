package cloudrun

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions declares the settings required to configure Cloud Run.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "GOOGLE_CLOUD_PROJECT", Description: "Google Cloud project — The project id the model endpoints run in (Cloud Run API enabled, billing on).",
			HelpURL: "https://console.cloud.google.com/projectselector2/home/dashboard", Required: new(true), Example: "acme-models-123456"},
		{Key: "GOOGLE_SERVICE_ACCOUNT_JSON", Description: "Google service account key — The key file contents (JSON) of a service account with the Cloud Run Admin role, and Cloud Run Invoker on the services it calls.",
			HelpURL: "https://console.cloud.google.com/iam-admin/serviceaccounts", Required: new(true), Example: `{"type":"service_account","client_email":"…","project_id":"acme-models"}`},
	}
}
