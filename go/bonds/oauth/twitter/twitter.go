// Package twitter implements X OAuth 2.0 PKCE and user profiles.
package twitter

import (
	"cmp"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "twitter"

type Config = oauthwire.ApplicationConfig
type Provider = oauthwire.Application

func New(config Config) (*Provider, error) {
	return oauthwire.NewApplication(config, oauthwire.ApplicationSpec{
		Name: Name, Label: "X", Scopes: "users.read tweet.read", TokenBasicAuth: true,
		AuthorizeURL: "https://x.com/i/oauth2/authorize", TokenURL: "https://api.twitter.com/2/oauth2/token",
		ProfileURL: "https://api.twitter.com/2/users/me", ProfileEnvelope: "data",
		ProfileParameters: map[string]string{"user.fields": "description,profile_image_url"},
		Definitions:       SecretDefinitions(), Normalize: normalize, RejectGrant: rejectedCode,
	})
}

func normalize(profile oauthwire.Fields) oauth.User {
	id := profile.Text("id")
	return oauth.User{Subject: id, Username: cmp.Or(profile.Text("username"), id) + "@" + Name,
		Name: profile.Text("name"), Bio: profile.Text("description"), Email: profile.Text("email"),
		Avatar: strings.Replace(profile.Text("profile_image_url"), "_normal", "_400x400", 1)}
}

func rejectedCode(status int, raw []byte) bool {
	if status != http.StatusBadRequest {
		return false
	}
	var response struct {
		Code        string `json:"error"`
		Description string `json:"error_description"`
	}
	return json.Unmarshal(raw, &response) == nil && (response.Code == "invalid_grant" ||
		response.Code == "invalid_request" && strings.Contains(strings.ToLower(response.Description), "authorization code"))
}

func SecretDefinitions() []secrets.Definition {
	required := true
	const help = "https://developer.x.com/en/portal/dashboard"
	return []secrets.Definition{
		{Key: "OAUTH_TWITTER_CLIENT_ID", Required: &required, HelpURL: help,
			Description: "X (Twitter) OAuth client ID — Create a project + app in the X developer portal, enable OAuth 2.0, and copy the client ID."},
		{Key: "OAUTH_TWITTER_CLIENT_SECRET", Required: &required, HelpURL: help,
			Description: "X (Twitter) OAuth client secret — Shown when enabling OAuth 2.0 for your app in the X developer portal."},
	}
}
