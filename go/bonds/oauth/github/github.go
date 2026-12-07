// Package github implements GitHub OAuth and verified mailbox discovery.
package github

import (
	"context"
	"errors"
	"net/url"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

type Config struct {
	ClientID, ClientSecret                       string
	AuthorizeURL, TokenURL, ProfileURL, EmailURL string
	Client                                       httpclient.Client
}

type Provider struct {
	wire   oauthwire.Client
	emails string
}

var _ oauth.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	profileURL := oauthwire.EnvOr(config.ProfileURL, "OAUTH_GITHUB_USER_URL", "https://api.github.com/user")
	emails := oauthwire.EnvOr(config.EmailURL, "OAUTH_GITHUB_EMAILS_URL", strings.TrimRight(profileURL, "/")+"/emails")
	if !oauthwire.ValidEndpoint(emails) {
		return nil, errors.New("github OAuth: invalid email endpoint")
	}
	wire, err := oauthwire.New(oauthwire.Config{
		ClientID: oauthwire.EnvOr(config.ClientID, "OAUTH_GITHUB_CLIENT_ID", ""), ClientSecret: oauthwire.EnvOr(config.ClientSecret, "OAUTH_GITHUB_CLIENT_SECRET", ""),
		AuthorizeURL: oauthwire.EnvOr(config.AuthorizeURL, "OAUTH_GITHUB_AUTHORIZE_URL", "https://github.com/login/oauth/authorize"),
		TokenURL:     oauthwire.EnvOr(config.TokenURL, "OAUTH_GITHUB_TOKEN_URL", "https://github.com/login/oauth/access_token"),
		ProfileURL:   profileURL,
		Scopes:       "read:user user:email", Client: config.Client,
	})
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, emails: emails}, nil
}

func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	return p.wire.Authorize(params)
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	token, err := p.wire.AccessToken(ctx, exchange)
	if err != nil {
		return oauth.User{}, err
	}
	type profile struct {
		ID               int64
		Login, Name, Bio string
		Avatar           string `json:"avatar_url"`
		Email            string
	}
	data, err := oauthwire.Profile[profile](ctx, p.wire, "", token)
	if err != nil {
		return oauth.User{}, err
	}
	if data.ID <= 0 {
		return oauth.User{}, oauth.ErrRejected
	}
	user := oauth.User{Subject: strconv.FormatInt(data.ID, 10), Username: data.Login + "@github", Name: data.Name, Bio: data.Bio,
		Avatar: data.Avatar, Email: data.Email, EmailVerified: data.Email != ""}
	type address struct {
		Email             string
		Primary, Verified bool
	}
	if emails, err := oauthwire.Profile[[]address](ctx, p.wire, p.emails, token); err == nil {
		var preferred string
		for _, email := range emails {
			if email.Verified && email.Email != "" {
				if preferred == "" || email.Primary {
					preferred = email.Email
				}
				if email.Primary {
					break
				}
			}
		}
		if preferred != "" {
			user.Email, user.EmailVerified = preferred, true
		}
	}
	return user, nil
}
