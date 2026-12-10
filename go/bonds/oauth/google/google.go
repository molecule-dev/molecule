// Package google implements Google OAuth authorization and OpenID user information.
package google

import (
	"cmp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "google"

type Config = oauthwire.ApplicationConfig
type Provider = oauthwire.Application

func New(config Config) (*Provider, error) {
	return oauthwire.NewApplication(config, oauthwire.ApplicationSpec{
		Name: Name, Label: "Google", Scopes: "openid email profile",
		AuthorizeURL: "https://accounts.google.com/o/oauth2/v2/auth", TokenURL: "https://www.googleapis.com/oauth2/v4/token",
		ProfileURL: "https://www.googleapis.com/oauth2/v3/userinfo", Definitions: SecretDefinitions(), Normalize: normalize,
	})
}

func normalize(profile oauthwire.Fields) oauth.User {
	subject, email := profile.Text("sub"), profile.Text("email")
	name := cmp.Or(profile.Text("name"), strings.TrimSpace(profile.Text("given_name")+" "+profile.Text("family_name")))
	return oauth.User{Subject: subject, Username: cmp.Or(email, subject) + "@" + Name, Name: name,
		Avatar: profile.Text("picture"), Email: email,
		EmailVerified: email != "" && (profile.True("email_verified") || profile.True("verified_email"))}
}

func SecretDefinitions() []secrets.Definition {
	required := true
	const help = "https://console.cloud.google.com/apis/credentials"
	return []secrets.Definition{
		{Key: "OAUTH_GOOGLE_CLIENT_ID", Required: &required, HelpURL: help, Example: "1234567890-abc.apps.googleusercontent.com",
			Description: "Google OAuth client ID — Google Cloud Console → APIs & Services → Credentials → Create OAuth 2.0 Client ID (Web application); add your app origin as an authorized JavaScript origin, and the app origin plus each page path that starts OAuth (e.g. {appUrl}/login) as authorized redirect URIs."},
		{Key: "OAUTH_GOOGLE_CLIENT_SECRET", Required: &required, HelpURL: help, Example: "GOCSPX-...",
			Description: "Google OAuth client secret — Shown when creating the OAuth 2.0 Client ID in Google Cloud Console."},
	}
}
