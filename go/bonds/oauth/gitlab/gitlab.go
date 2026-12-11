// Package gitlab implements GitLab OAuth PKCE and verified user profiles.
package gitlab

import (
	"cmp"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "gitlab"

type Config = oauthwire.ApplicationConfig
type Provider = oauthwire.Application

var confirmationTimestamp = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)

func New(config Config) (*Provider, error) {
	return oauthwire.NewApplication(config, oauthwire.ApplicationSpec{
		Name: Name, Label: "GitLab", Scopes: "read_user",
		AuthorizeURL: "https://gitlab.com/oauth/authorize", TokenURL: "https://gitlab.com/oauth/token",
		ProfileURL: "https://gitlab.com/api/v4/user", Definitions: SecretDefinitions(), Normalize: normalize,
		RejectGrant: rejectGrant,
	})
}

func rejectGrant(status int, body []byte) bool {
	if oauthwire.InvalidGrant(status, body) {
		return true
	}
	if status < 200 || status >= 300 {
		return false
	}
	var response struct {
		AccessToken string `json:"access_token"`
	}
	return json.Unmarshal(body, &response) == nil && response.AccessToken == ""
}

func normalize(profile oauthwire.Fields) oauth.User {
	id, err := json.Marshal(profile["id"])
	if err != nil {
		return oauth.User{}
	}
	subject := oauthwire.Subject(id)
	email, confirmedAt := profile.Text("email"), profile.Text("confirmed_at")
	_, dateError := time.Parse(time.RFC3339Nano, confirmedAt)
	verified := email != "" && dateError == nil && !strings.HasPrefix(confirmedAt, "0000-") && confirmationTimestamp.MatchString(confirmedAt)
	return oauth.User{Subject: subject, Username: cmp.Or(profile.Text("username"), subject) + "@" + Name,
		Name: profile.Text("name"), Bio: profile.Text("bio"), Avatar: profile.Text("avatar_url"), Email: email, EmailVerified: verified}
}
