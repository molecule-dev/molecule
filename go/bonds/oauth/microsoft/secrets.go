package microsoft

import "github.com/molecule-dev/molecule/go/core/secrets"

func SecretDefinitions() []secrets.Definition {
	required, optional := true, false
	const help = "https://entra.microsoft.com/"
	return []secrets.Definition{
		{Key: "OAUTH_MICROSOFT_CLIENT_ID", Required: &required, HelpURL: help,
			Description: "Microsoft application (client) ID — Microsoft Entra ID → App registrations → New registration; copy the Application (client) ID."},
		{Key: "OAUTH_MICROSOFT_CLIENT_SECRET", Required: &required, HelpURL: help,
			Description: "Microsoft client secret — App registration → Certificates & secrets → New client secret; copy the Value."},
		{Key: "OAUTH_MICROSOFT_TENANT_ID", Required: &optional, HelpURL: help, Example: "common",
			Description: "Microsoft directory (tenant) ID — Copy the Directory (tenant) ID from the app registration overview, or use \"common\" for multi-tenant."},
	}
}
