// Package discord exchanges Discord OAuth codes and verifies Discord profiles.
package discord

import (
	"cmp"
	"net/url"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "discord"

type Config = oauthwire.ApplicationConfig
type Provider = oauthwire.Application

func New(cfg Config) (*Provider, error) {
	return oauthwire.NewApplication(cfg, oauthwire.ApplicationSpec{
		Name: Name, Label: "Discord", Scopes: "identify email",
		AuthorizeURL: "https://discord.com/oauth2/authorize", TokenURL: "https://discord.com/api/oauth2/token",
		ProfileURL: "https://discord.com/api/users/@me", Definitions: SecretDefinitions(), Normalize: normalize,
	})
}

func normalize(profile oauthwire.Fields) oauth.User {
	id, handle, email := profile.Text("id"), profile.Text("username"), profile.Text("email")
	var avatar string
	if hash := profile.Text("avatar"); hash != "" {
		avatar = "https://cdn.discordapp.com/avatars/" + url.PathEscape(id) + "/" + url.PathEscape(hash) + ".png"
	}
	return oauth.User{Subject: id, Username: cmp.Or(handle, id) + "@" + Name, Name: cmp.Or(profile.Text("global_name"), handle),
		Avatar: avatar, Email: email, EmailVerified: email != "" && profile.True("verified")}
}

func SecretDefinitions() []secrets.Definition {
	required := true
	const help = "https://discord.com/developers/applications"
	return []secrets.Definition{
		{Key: "OAUTH_DISCORD_CLIENT_ID", Required: &required, HelpURL: help, Example: "1234567890123456789",
			Description: "Discord OAuth client ID — Discord Developer Portal → Applications → New Application → OAuth2. Register the exact application callback URI."},
		{Key: "OAUTH_DISCORD_CLIENT_SECRET", Required: &required, HelpURL: help,
			Description: "Discord OAuth client secret — Shown under OAuth2 → General in the Discord Developer Portal."},
	}
}
