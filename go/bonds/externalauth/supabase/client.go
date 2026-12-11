package supabase

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"path"
	"strings"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// ErrServiceRoleUnavailable lets an application keep using its anonymous client.
var ErrServiceRoleUnavailable = errors.New("supabase: SUPABASE_SERVICE_ROLE_KEY is not connected")

// Client is an immutable, project-scoped transport for Supabase HTTP APIs.
type Client struct {
	transport  vendorwire.Transport
	key        string
	userToken  string
	privileged bool
}

func (Client) String() string   { return "Supabase project client" }
func (Client) GoString() string { return "Supabase project client" }

// WithUserToken returns an anonymous-key client with the user's RLS identity.
func (c *Client) WithUserToken(token string) (*Client, error) {
	if c == nil || c.key == "" || c.privileged || !validCredential(token) || serviceCredential(token) {
		return nil, errors.New("supabase: a public client and a valid user token are required")
	}
	bound := *c
	bound.userToken = token
	return &bound, nil
}

// Do sends a request to a project API. Use an absolute path within the project
// and place parameters in Request.Query. The client supplies its credentials.
func (c *Client) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	if c == nil || c.key == "" || request.BaseURL != "" || !projectPath(request.URL) {
		return httpclient.Response{}, errors.New("supabase: a configured client and a project API path are required")
	}
	request.Header = request.Header.Clone()
	if request.Header == nil {
		request.Header = make(http.Header)
	}
	for name := range request.Header {
		if strings.EqualFold(name, "Apikey") || strings.EqualFold(name, "Authorization") {
			delete(request.Header, name)
		}
	}
	request.Header.Set("Apikey", c.key)
	bearer := c.key
	if c.userToken != "" {
		bearer = c.userToken
	}
	request.Header.Set("Authorization", "Bearer "+bearer)
	response, err := c.transport.Do(ctx, request)
	if err != nil {
		return httpclient.Response{Status: response.Status}, err
	}
	return response, nil
}

func projectPath(raw string) bool {
	target, err := url.ParseRequestURI(raw)
	if err != nil || target.IsAbs() || target.Host != "" || target.RawQuery != "" || target.ForceQuery ||
		strings.ContainsAny(target.Path, "\\#\x00\r\n") || path.Clean(target.Path) != strings.TrimSuffix(target.Path, "/") || strings.Contains(strings.ToLower(raw), "%2f") {
		return false
	}
	for _, api := range []string{"/auth/v1/", "/rest/v1/", "/storage/v1/", "/functions/v1/", "/graphql/v1", "/realtime/v1/"} {
		if strings.HasSuffix(api, "/") && strings.HasPrefix(target.Path, api) || target.Path == api {
			return true
		}
	}
	return false
}
