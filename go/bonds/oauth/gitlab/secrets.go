package gitlab

import "github.com/molecule-dev/molecule/go/core/secrets"

const (
	clientIDKey     = "OAUTH_GITLAB_CLIENT_ID"
	clientSecretKey = "OAUTH_GITLAB_CLIENT_SECRET"
	applicationHelp = "https://gitlab.com/-/user_settings/applications"
)

// SecretDefinitions describes the GitLab OAuth application bindings.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: clientIDKey, Required: &required, HelpURL: applicationHelp,
			Description: "GitLab OAuth application ID — GitLab → User settings → Applications → New application; set the Redirect URI to your APP ORIGIN plus each page path that starts OAuth (e.g. {appUrl} and {appUrl}/login) — GitLab matches redirect URIs exactly, and the API sends redirect_uri = APP_ORIGIN + the initiating page path."},
		{Key: clientSecretKey, Required: &required, HelpURL: applicationHelp, Description: "GitLab OAuth secret — Shown when creating the application in GitLab."},
	}
}
