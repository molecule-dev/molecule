package github

import "github.com/molecule-dev/molecule/go/core/secrets"

const (
	clientIDKey     = "OAUTH_GITHUB_CLIENT_ID"
	clientSecretKey = "OAUTH_GITHUB_CLIENT_SECRET"
	applicationHelp = "https://github.com/settings/developers"
)

// SecretDefinitions describes the confidential GitHub OAuth application.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: clientIDKey, Required: &required, HelpURL: applicationHelp, Example: "Iv1.abc123...",
			Description: "GitHub OAuth client ID — GitHub → Settings → Developer settings → OAuth Apps → New OAuth App; set the Authorization callback URL to your APP ORIGIN plus each page path that starts OAuth (e.g. {appUrl} and {appUrl}/login) — the API sends redirect_uri = APP_ORIGIN + the initiating page path."},
		{Key: clientSecretKey, Required: &required, HelpURL: applicationHelp,
			Description: "GitHub OAuth client secret — Generate a client secret on your GitHub OAuth App page."},
	}
}
