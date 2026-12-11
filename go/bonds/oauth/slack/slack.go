// Package slack implements Sign in with Slack OpenID Connect.
package slack

import (
	"cmp"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "slack"

type Config = oauthwire.ApplicationConfig
type Provider = oauthwire.Application

func New(cfg Config) (*Provider, error) {
	return oauthwire.NewApplication(cfg, oauthwire.ApplicationSpec{
		Name: Name, Label: "Slack", Scopes: "openid profile email",
		AuthorizeURL: "https://slack.com/openid/connect/authorize", TokenURL: "https://slack.com/api/openid.connect.token",
		ProfileURL: "https://slack.com/api/openid.connect.userInfo", Definitions: SecretDefinitions(),
		Normalize: normalize, TokenError: tokenError,
	})
}

func tokenError(status int, body []byte) error {
	if status != http.StatusOK && status != http.StatusBadRequest {
		return nil
	}
	var response struct {
		OK    *bool  `json:"ok"`
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &response) != nil {
		return oauthwire.ErrUpstream
	}
	failed := response.OK != nil && !*response.OK
	if status == http.StatusBadRequest || failed {
		switch response.Error {
		case "invalid_grant", "invalid_code", "code_already_used":
			return oauth.ErrRejected
		case "invalid_client", "invalid_client_id", "bad_client_secret":
			return oauthwire.ErrConfiguration
		}
	}
	if status == http.StatusOK && failed {
		return oauth.ErrRejected
	}
	return nil
}

func normalize(profile oauthwire.Fields) oauth.User {
	if accepted, known := profile["ok"].(bool); known && !accepted {
		return oauth.User{}
	}
	subject, email, name := profile.Text("sub"), profile.Text("email"), profile.Text("name")
	if strings.TrimSpace(name) == "" {
		var parts []string
		for _, field := range []string{"given_name", "family_name"} {
			if part := profile.Text(field); strings.TrimSpace(part) != "" {
				parts = append(parts, part)
			}
		}
		name = strings.Join(parts, " ")
	}
	avatar := cmp.Or(profile.Text("picture"), profile.Text("https://slack.com/user_image_512"), profile.Text("https://slack.com/user_image_192"))
	return oauth.User{Subject: subject, Username: cmp.Or(email, name, subject) + "@" + Name, Name: name,
		Avatar: avatar, Email: email, EmailVerified: email != "" && profile.True("email_verified")}
}

func SecretDefinitions() []secrets.Definition {
	required := true
	const help = "https://api.slack.com/apps"
	return []secrets.Definition{
		{Key: "OAUTH_SLACK_CLIENT_ID", Required: &required, HelpURL: help, Example: "123456789012.3456789012345",
			Description: "Slack OAuth client ID — Slack API Apps → Basic Information → App Credentials; add your app origin under OAuth & Permissions → Redirect URLs and enable Public Distribution."},
		{Key: "OAUTH_SLACK_CLIENT_SECRET", Required: &required, HelpURL: help,
			Description: "Slack OAuth client secret — Shown under Basic Information → App Credentials in Slack API Apps."},
	}
}
