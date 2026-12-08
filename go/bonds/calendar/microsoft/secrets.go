package microsoft

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the application credentials used to refresh Calendar access.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "OAUTH_MICROSOFT_CLIENT_ID", Description: "Application client ID from Microsoft Entra ID app registrations.", HelpURL: "https://entra.microsoft.com/"},
		{Key: "OAUTH_MICROSOFT_CLIENT_SECRET", Description: "Client secret value from Certificates & secrets for the Microsoft Entra application.", HelpURL: "https://entra.microsoft.com/"},
	}
}
