// Package facebook exchanges Meta OAuth codes and reads Facebook profiles.
package facebook

import (
	"cmp"
	"encoding/json"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "facebook"

type Config = oauthwire.ApplicationConfig
type Provider = oauthwire.Application

func New(cfg Config) (*Provider, error) {
	return oauthwire.NewApplication(cfg, oauthwire.ApplicationSpec{
		Name: Name, Label: "Facebook", Scopes: "email,public_profile", WithoutPKCE: true, ImplicitGrantType: true,
		AuthorizeURL: "https://www.facebook.com/dialog/oauth", TokenURL: "https://graph.facebook.com/oauth/access_token",
		ProfileURL:  "https://graph.facebook.com/me?fields=id,name,email,picture.type(large)",
		Definitions: SecretDefinitions(), Normalize: normalize, RejectGrant: rejectedGrant,
	})
}

func normalize(profile oauthwire.Fields) oauth.User {
	id, email := profile.Text("id"), profile.Text("email")
	picture := profile.Object("picture").Object("data")
	var avatar string
	if !picture.True("is_silhouette") {
		avatar = picture.Text("url")
	}
	return oauth.User{Subject: id, Username: cmp.Or(email, id) + "@" + Name, Name: profile.Text("name"), Avatar: avatar, Email: email}
}

func rejectedGrant(status int, body []byte) bool {
	if status != http.StatusBadRequest {
		return false
	}
	if oauthwire.InvalidGrant(status, body) {
		return true
	}
	var response struct {
		Error struct {
			Type    string `json:"type"`
			Code    int    `json:"code"`
			Subcode int    `json:"error_subcode"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &response) != nil || response.Error.Type != "OAuthException" || response.Error.Code != 100 {
		return false
	}
	switch response.Error.Subcode {
	case 36007, 36008, 36009:
		return true
	default:
		return false
	}
}

func SecretDefinitions() []secrets.Definition {
	required := true
	const help = "https://developers.facebook.com/apps/"
	return []secrets.Definition{
		{Key: "OAUTH_FACEBOOK_CLIENT_ID", Required: &required, HelpURL: help, Example: "123456789012345",
			Description: "Facebook App ID — Meta for Developers → Your App → App Settings → Basic; add your app origin under Facebook Login → Settings → Valid OAuth Redirect URIs."},
		{Key: "OAUTH_FACEBOOK_CLIENT_SECRET", Required: &required, HelpURL: help,
			Description: "Facebook App Secret — Shown under App Settings → Basic in Meta for Developers."},
	}
}
