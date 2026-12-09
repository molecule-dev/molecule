// Package linkedin exchanges LinkedIn OAuth codes and verifies LinkedIn profiles.
package linkedin

import (
	"cmp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "linkedin"

type Config = oauthwire.ApplicationConfig
type Provider = oauthwire.Application

func New(cfg Config) (*Provider, error) {
	return oauthwire.NewApplication(cfg, oauthwire.ApplicationSpec{
		Name: Name, Label: "LinkedIn", Scopes: "openid profile email", WithoutPKCE: true,
		AuthorizeURL: "https://www.linkedin.com/oauth/v2/authorization", TokenURL: "https://www.linkedin.com/oauth/v2/accessToken",
		ProfileURL: "https://api.linkedin.com/v2/userinfo", Definitions: SecretDefinitions(), Normalize: normalize,
	})
}

func normalize(profile oauthwire.Fields) oauth.User {
	id, email := profile.Text("sub"), profile.Text("email")
	name := cmp.Or(profile.Text("name"), strings.TrimSpace(profile.Text("given_name")+" "+profile.Text("family_name")))
	return oauth.User{Subject: id, Username: cmp.Or(email, id) + "@" + Name, Name: name, Avatar: profile.Text("picture"),
		Email: email, EmailVerified: email != "" && profile.True("email_verified")}
}

func SecretDefinitions() []secrets.Definition {
	required := true
	const help = "https://www.linkedin.com/developers/apps"
	return []secrets.Definition{
		{Key: "OAUTH_LINKEDIN_CLIENT_ID", Required: &required, HelpURL: help,
			Description: `LinkedIn OAuth Client ID — LinkedIn Developer Portal → Your App → Products → add "Sign In with LinkedIn using OpenID Connect"; copy Client ID from Auth tab and add your app origin to Authorized redirect URLs.`},
		{Key: "OAUTH_LINKEDIN_CLIENT_SECRET", Required: &required, HelpURL: help,
			Description: "LinkedIn OAuth Client Secret — Shown under the Auth tab in the LinkedIn Developer Portal."},
	}
}
