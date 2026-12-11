// Package zoom implements scheduled meetings over Zoom's REST API.
package zoom

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/videomeetings"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	"golang.org/x/sync/singleflight"
)

type Config struct {
	AccountID, ClientID, ClientSecret string `json:"-"`
	APIURL, OAuthURL                  string
	AccessToken                       func(context.Context) (string, error) `json:"-"`
	Client                            httpclient.Client                     `json:"-"`
	Clock                             func() time.Time                      `json:"-"`
}

func (Config) String() string     { return "Zoom video meetings configuration" }
func (c Config) GoString() string { return c.String() }

type accountToken struct {
	value   string
	expires time.Time
}

type Provider struct {
	client           httpclient.Client
	accessToken      func(context.Context) (string, error)
	apiURL, oauthURL string
	accountID, basic string
	clock            func() time.Time
	cached           atomic.Pointer[accountToken]
	refresh          singleflight.Group
}

var _ videomeetings.Provider = (*Provider)(nil)

const (
	defaultAPIURL   = "https://api.zoom.us/v2"
	defaultOAuthURL = "https://zoom.us/oauth/token"
)

func New(config Config) (*Provider, error) {
	if config.APIURL == "" {
		config.APIURL = defaultAPIURL
	}
	if config.OAuthURL == "" {
		config.OAuthURL = defaultOAuthURL
	}
	if !oauthwire.ValidEndpoint(config.APIURL) || !oauthwire.ValidEndpoint(config.OAuthURL) {
		return nil, errors.New("zoom: invalid service endpoint")
	}
	api, _ := url.Parse(config.APIURL)
	if api.RawQuery != "" || api.ForceQuery {
		return nil, errors.New("zoom: invalid API base URL")
	}
	var basic string
	if config.AccessToken == nil {
		if strings.TrimRight(config.APIURL, "/") == defaultAPIURL && config.OAuthURL == defaultOAuthURL && config.Client == nil {
			config.AccountID = oauthwire.EnvOr(config.AccountID, "ZOOM_ACCOUNT_ID", "")
			config.ClientID = oauthwire.EnvOr(config.ClientID, "ZOOM_CLIENT_ID", "")
			config.ClientSecret = oauthwire.EnvOr(config.ClientSecret, "ZOOM_CLIENT_SECRET", "")
		}
		if strings.TrimSpace(config.AccountID) == "" || strings.TrimSpace(config.ClientID) == "" || strings.TrimSpace(config.ClientSecret) == "" || strings.ContainsRune(config.ClientID, ':') {
			return nil, errors.New("zoom: complete account OAuth credentials or an access token resolver are required")
		}
		basic = "Basic " + base64.StdEncoding.EncodeToString([]byte(config.ClientID+":"+config.ClientSecret))
	}
	if config.Client == nil {
		var err error
		config.Client, err = nethttp.New(nethttp.Config{RejectRedirects: true, MaxResponseBytes: 4 << 20})
		if err != nil {
			return nil, err
		}
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{
		client: config.Client, accessToken: config.AccessToken, apiURL: strings.TrimRight(config.APIURL, "/"),
		oauthURL: config.OAuthURL, accountID: config.AccountID, basic: basic, clock: config.Clock,
	}, nil
}

func (*Provider) Name() string { return "zoom" }

func (*Provider) String() string     { return "Zoom video meetings provider" }
func (p *Provider) GoString() string { return p.String() }

func validToken(token string) bool {
	return token != "" && len(token) <= 8192 && strings.IndexFunc(token, func(ch rune) bool { return ch <= ' ' || ch >= 127 }) == -1
}

func (p *Provider) token(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if p.accessToken != nil {
		token, err := p.accessToken(ctx)
		if err != nil || !validToken(token) {
			return "", errors.New("zoom: user access token unavailable")
		}
		return token, nil
	}
	if current := p.cached.Load(); current != nil && p.clock().Before(current.expires) {
		return current.value, nil
	}
	result := p.refresh.DoChan("account", func() (any, error) {
		if current := p.cached.Load(); current != nil && p.clock().Before(current.expires) {
			return current.value, nil
		}
		// One canceled caller must not invalidate a refresh used by other requests.
		refresh, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		started := p.clock()
		header := http.Header{"Authorization": {p.basic}, "Content-Type": {"application/x-www-form-urlencoded"}}
		query := url.Values{"grant_type": {"account_credentials"}, "account_id": {p.accountID}}
		response, meta, err := httpclient.JSON[struct {
			Token   string `json:"access_token"`
			Expires *int64 `json:"expires_in"`
		}](refresh, p.client, httpclient.Request{Method: http.MethodPost, URL: p.oauthURL, Header: header, Query: query})
		if err != nil || meta.Status < 200 || meta.Status >= 300 {
			return "", &vendorwire.Failure{Status: meta.Status, Cause: errors.New("zoom: account OAuth request failed")}
		}
		if !validToken(response.Token) {
			return "", errors.New("zoom: OAuth response omitted a valid access token")
		}
		seconds := int64(3300)
		if response.Expires != nil {
			seconds = min(*response.Expires, 86400)
		}
		if seconds > 60 {
			p.cached.Store(&accountToken{value: response.Token, expires: started.Add(time.Duration(seconds-60) * time.Second)})
		}
		return response.Token, nil
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case reply := <-result:
		if reply.Err != nil {
			return "", reply.Err
		}
		return reply.Val.(string), nil
	}
}

func (p *Provider) request(ctx context.Context, method, path string, query url.Values, body, target any) (int, error) {
	token, err := p.token(ctx)
	if err != nil {
		return 0, err
	}
	response, err := p.client.Do(ctx, httpclient.Request{
		Method: method, URL: p.apiURL + path, Query: query, Body: body,
		Header: http.Header{"Authorization": {"Bearer " + token}, "Accept": {"application/json"}},
	})
	if err != nil || response.Status < 200 || response.Status >= 300 {
		if ctx.Err() != nil {
			return response.Status, ctx.Err()
		}
		return response.Status, &vendorwire.Failure{Status: response.Status, Cause: errors.New("zoom: meeting request failed")}
	}
	if target != nil && json.Unmarshal(response.Body, target) != nil {
		return response.Status, errors.New("zoom: invalid meeting response")
	}
	return response.Status, nil
}

func userPath(user string) (string, error) {
	if user == "" {
		user = "me"
	}
	if user == "." || user == ".." || len(user) > 1024 || strings.ContainsAny(user, "/\\") {
		return "", errors.New("zoom: invalid user identifier")
	}
	return "/users/" + url.PathEscape(user) + "/meetings", nil
}

func meetingPath(id string) (string, error) {
	if id == "" || len(id) > 1024 || id == "." || id == ".." {
		return "", errors.New("zoom: invalid meeting identifier")
	}
	escaped := url.PathEscape(id)
	if strings.HasPrefix(id, "/") || strings.Contains(id, "//") {
		escaped = url.PathEscape(escaped)
	}
	return "/meetings/" + escaped, nil
}

func (p *Provider) Create(ctx context.Context, user string, options videomeetings.CreateOptions) (videomeetings.Meeting, error) {
	if strings.TrimSpace(options.Topic) == "" {
		return videomeetings.Meeting{}, errors.New("zoom: a meeting topic is required")
	}
	path, err := userPath(user)
	if err != nil {
		return videomeetings.Meeting{}, err
	}
	patch := videomeetings.UpdateOptions{Topic: &options.Topic, Agenda: options.Agenda, Password: options.Password,
		StartTime: options.StartTime, DurationMinutes: options.DurationMinutes, Timezone: options.Timezone, Settings: options.Settings}
	body := meetingBody(patch)
	body["type"] = meetingType(options.Type, options.StartTime != nil)
	var response wireMeeting
	if _, err := p.request(ctx, http.MethodPost, path, nil, body, &response); err != nil {
		return videomeetings.Meeting{}, err
	}
	return response.meeting()
}

func (p *Provider) Get(ctx context.Context, id string) (*videomeetings.Meeting, error) {
	path, err := meetingPath(id)
	if err != nil {
		return nil, err
	}
	var response wireMeeting
	status, err := p.request(ctx, http.MethodGet, path, nil, nil, &response)
	if status == http.StatusNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	meeting, err := response.meeting()
	if err != nil {
		return nil, err
	}
	return &meeting, nil
}

func (p *Provider) Update(ctx context.Context, id string, options videomeetings.UpdateOptions) (videomeetings.Meeting, error) {
	path, err := meetingPath(id)
	if err != nil {
		return videomeetings.Meeting{}, err
	}
	status, err := p.request(ctx, http.MethodPatch, path, nil, meetingBody(options), nil)
	if status == http.StatusNotFound {
		return videomeetings.Meeting{}, videomeetings.ErrNotFound
	}
	if err != nil {
		return videomeetings.Meeting{}, err
	}
	meeting, err := p.Get(ctx, id)
	if err != nil {
		return videomeetings.Meeting{}, err
	}
	if meeting == nil {
		return videomeetings.Meeting{}, videomeetings.ErrNotFound
	}
	return *meeting, nil
}

func (p *Provider) Delete(ctx context.Context, id string) error {
	path, err := meetingPath(id)
	if err != nil {
		return err
	}
	status, err := p.request(ctx, http.MethodDelete, path, nil, nil, nil)
	if status == http.StatusNotFound {
		return nil
	}
	return err
}

func (p *Provider) List(ctx context.Context, user string, options videomeetings.ListOptions) (videomeetings.Page, error) {
	path, err := userPath(user)
	if err != nil {
		return videomeetings.Page{}, err
	}
	kind := "scheduled"
	switch options.Type {
	case videomeetings.Instant, videomeetings.Live:
		kind = "live"
	case videomeetings.Upcoming:
		kind = "upcoming"
	}
	query := url.Values{"type": {kind}}
	if options.PageSize != nil {
		query.Set("page_size", strconv.Itoa(*options.PageSize))
	}
	if options.PageToken != "" {
		query.Set("next_page_token", options.PageToken)
	}
	var response struct {
		Meetings      []wireMeeting `json:"meetings"`
		NextPageToken string        `json:"next_page_token"`
	}
	if _, err := p.request(ctx, http.MethodGet, path, query, nil, &response); err != nil {
		return videomeetings.Page{}, err
	}
	page := videomeetings.Page{NextPageToken: response.NextPageToken, Meetings: make([]videomeetings.Meeting, 0, len(response.Meetings))}
	for _, raw := range response.Meetings {
		meeting, err := raw.meeting()
		if err != nil {
			return videomeetings.Page{}, err
		}
		page.Meetings = append(page.Meetings, meeting)
	}
	return page, nil
}
