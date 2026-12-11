package generic

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"golang.org/x/net/http/httpguts"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauthclient"
)

func validCredentials(value string) bool {
	return value != "" && strings.IndexFunc(value, func(r rune) bool {
		return unicode.IsControl(r) || unicode.IsSpace(r)
	}) == -1
}

func validRedirect(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.User != nil || u.Fragment != "" {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case "javascript", "data", "file":
		return false
	case "http", "https":
		_, err := endpoint(raw)
		return err == nil
	default:
		return true
	}
}

func addParameters(destination, additional url.Values, reserved ...string) error {
	for key, values := range additional {
		if slices.Contains(reserved, key) || key == "" {
			return ErrInput
		}
		destination[key] = slices.Clone(values)
	}
	return nil
}

func (*Provider) GetAuthorizationURL(config oauthclient.Config, options oauthclient.AuthorizationOptions) (*url.URL, error) {
	address, err := endpoint(config.AuthorizationURL)
	if err != nil || !validCredentials(config.ClientID) || !validRedirect(config.RedirectURI) {
		return nil, ErrInput
	}
	values := address.Query()
	values.Set("client_id", config.ClientID)
	values.Set("redirect_uri", config.RedirectURI)
	values.Set("response_type", string(oauthclient.CodeResponse))
	if len(config.Scopes) > 0 {
		delimiter := config.ScopeDelimiter
		if delimiter == "" {
			delimiter = " "
		}
		values.Set("scope", strings.Join(config.Scopes, delimiter))
	}
	if options.State != "" {
		values.Set("state", options.State)
	}
	if options.CodeChallenge != "" {
		method := options.CodeChallengeMethod
		if method == "" {
			method = "S256"
		}
		if method != "S256" && method != "plain" {
			return nil, ErrInput
		}
		values.Set("code_challenge", options.CodeChallenge)
		values.Set("code_challenge_method", method)
	}
	if err := addParameters(values, options.AdditionalParams,
		"client_id", "client_secret", "redirect_uri", "response_type", "scope", "state", "code_challenge", "code_challenge_method"); err != nil {
		return nil, err
	}
	address.RawQuery = values.Encode()
	return address, nil
}

func (p *Provider) tokenRequest(ctx context.Context, config oauthclient.Config, target string, form url.Values) (httpclient.Response, error) {
	address, err := endpoint(target)
	if err != nil || !validCredentials(config.ClientID) || strings.IndexFunc(config.ClientSecret, unicode.IsControl) >= 0 {
		return httpclient.Response{}, ErrInput
	}
	header := http.Header{
		"Content-Type": {"application/x-www-form-urlencoded"},
		"Accept":       {"application/json"},
	}
	if p.config.ClientAuthMethod == AuthHeader {
		if strings.ContainsRune(config.ClientID, ':') {
			return httpclient.Response{}, ErrInput
		}
		auth := base64.StdEncoding.EncodeToString([]byte(config.ClientID + ":" + config.ClientSecret))
		header.Set("Authorization", "Basic "+auth)
	} else {
		form.Set("client_id", config.ClientID)
		if config.ClientSecret != "" {
			form.Set("client_secret", config.ClientSecret)
		}
	}
	return p.send(ctx, address, httpclient.Request{Method: http.MethodPost, Header: header, Body: form.Encode()})
}

func tokenValue(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) == nil {
		return value
	}
	return ""
}

func (p *Provider) parseToken(reply httpclient.Response) (oauthclient.Tokens, error) {
	var access, refresh, typ, scope, expires, providerError, accountID string
	if strings.Contains(strings.ToLower(reply.Header.Get("Content-Type")), "application/json") {
		var data map[string]json.RawMessage
		if json.Unmarshal(reply.Body, &data) != nil {
			return oauthclient.Tokens{}, ErrToken
		}
		access, refresh, typ, scope = tokenValue(data["access_token"]), tokenValue(data["refresh_token"]),
			tokenValue(data["token_type"]), tokenValue(data["scope"])
		providerError = tokenValue(data["error"])
		accountID = tokenValue(data["user_id"])
		if raw, exists := data["expires_in"]; exists && string(raw) != "null" {
			expires = tokenValue(raw)
			if expires == "" && string(raw) != "\"\"" {
				expires = string(raw)
			}
		}
	} else {
		data, err := url.ParseQuery(string(reply.Body))
		if err != nil {
			return oauthclient.Tokens{}, ErrToken
		}
		access, refresh, typ, scope = data.Get("access_token"), data.Get("refresh_token"), data.Get("token_type"), data.Get("scope")
		providerError, expires = data.Get("error"), data.Get("expires_in")
		accountID = data.Get("user_id")
	}
	if providerError != "" {
		return oauthclient.Tokens{}, ErrTokenRejected
	}
	if typ == "" {
		typ = "Bearer"
	}
	if !validCredentials(access) || refresh != "" && !validCredentials(refresh) || !httpguts.ValidHeaderFieldName(typ) {
		return oauthclient.Tokens{}, ErrToken
	}
	result := oauthclient.Tokens{AccessToken: access, RefreshToken: refresh, TokenType: typ, Scope: scope, ProviderAccountID: accountID}
	if expires != "" {
		seconds, err := strconv.ParseFloat(expires, 64)
		if err != nil || math.IsNaN(seconds) || seconds < 0 || seconds >= float64(math.MaxInt64)/float64(time.Second) {
			return oauthclient.Tokens{}, ErrToken
		}
		result.ExpiresIn = &seconds
		result.ExpiresAt = p.config.Clock().Add(time.Duration(seconds * float64(time.Second))).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return result, nil
}

func (p *Provider) GetToken(ctx context.Context, config oauthclient.Config, code string, options oauthclient.ExchangeOptions) (oauthclient.Tokens, error) {
	if !validCredentials(code) || !validRedirect(config.RedirectURI) {
		return oauthclient.Tokens{}, ErrInput
	}
	form := url.Values{"grant_type": {string(oauthclient.AuthorizationCode)}, "code": {code}, "redirect_uri": {config.RedirectURI}}
	if options.CodeVerifier != "" {
		if !validCredentials(options.CodeVerifier) {
			return oauthclient.Tokens{}, ErrInput
		}
		form.Set("code_verifier", options.CodeVerifier)
	}
	if err := addParameters(form, options.AdditionalParams, "grant_type", "code", "redirect_uri", "code_verifier", "client_id", "client_secret"); err != nil {
		return oauthclient.Tokens{}, err
	}
	reply, err := p.tokenRequest(ctx, config, config.TokenURL, form)
	if err != nil {
		return oauthclient.Tokens{}, err
	}
	return p.parseToken(reply)
}

func (p *Provider) RefreshToken(ctx context.Context, config oauthclient.Config, token string) (oauthclient.Tokens, error) {
	if !validCredentials(token) {
		return oauthclient.Tokens{}, ErrInput
	}
	form := url.Values{"grant_type": {string(oauthclient.RefreshGrant)}, "refresh_token": {token}}
	reply, err := p.tokenRequest(ctx, config, config.TokenURL, form)
	if err != nil {
		return oauthclient.Tokens{}, err
	}
	return p.parseToken(reply)
}

func (p *Provider) RevokeToken(ctx context.Context, config oauthclient.Config, token string) error {
	if config.RevocationURL == "" {
		return ErrNoRevocationURL
	}
	if !validCredentials(token) {
		return ErrInput
	}
	_, err := p.tokenRequest(ctx, config, config.RevocationURL, url.Values{p.config.RevocationTokenParameter: {token}})
	return err
}
