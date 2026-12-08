package forge

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/gitprovider"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type Config struct {
	// Hosts are additional trusted instances configured by the deployment.
	Hosts  []string
	Client httpclient.Client
}

type Definition[T any] struct {
	ID, Label, DefaultHost, DefaultAPI, APIPath string
	Auth                                        gitprovider.Authentication
	BasicUsername, Accept, Scheme               string
	ListPath, LookupPath, PageSize              string
	ListQuery, LookupQuery                      url.Values
	SinglePathSegment, Wrapped                  bool
	Normalize                                   func(T, string) *gitprovider.Repository
}

type Provider[T any] struct {
	definition Definition[T]
	hosts      map[string]struct{}
	client     httpclient.Client
}

var hostSyntax = regexp.MustCompile("^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?$")

func New[T any](config Config, definition Definition[T]) (*Provider[T], error) {
	hosts := map[string]struct{}{definition.DefaultHost: {}}
	for _, raw := range config.Hosts {
		host := strings.ToLower(raw)
		if !validHost(host) {
			return nil, gitprovider.ErrInput
		}
		hosts[host] = struct{}{}
	}
	client := config.Client
	if client == nil {
		defaultClient, err := nethttp.New(nethttp.Config{Timeout: 15 * time.Second, MaxResponseBytes: 8 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
		client = defaultClient
	}
	return &Provider[T]{definition: definition, client: client, hosts: hosts}, nil
}

func validHost(host string) bool {
	if len(host) > 259 || !hostSyntax.MatchString(host) || strings.Contains(host, "..") {
		return false
	}
	if _, port, found := strings.Cut(host, ":"); found {
		number, err := strconv.Atoi(port)
		return err == nil && number > 0 && number <= 65535
	}
	return true
}

func (p *Provider[T]) ID() string                                 { return p.definition.ID }
func (p *Provider[T]) Label() string                              { return p.definition.Label }
func (p *Provider[T]) DefaultHost() string                        { return p.definition.DefaultHost }
func (p *Provider[T]) Authentication() gitprovider.Authentication { return p.definition.Auth }
func (p *Provider[T]) BasicAuthUsername() (string, bool) {
	return p.definition.BasicUsername, p.definition.BasicUsername != ""
}

func (p *Provider[T]) host(input string) (string, error) {
	if input == "" {
		return p.DefaultHost(), nil
	}
	input = strings.ToLower(input)
	if _, allowed := p.hosts[input]; !allowed {
		return "", gitprovider.ErrHost
	}
	return input, nil
}

func (p *Provider[T]) APIBaseForHost(input string) (string, error) {
	host, err := p.host(input)
	if err != nil {
		return "", err
	}
	if host == p.DefaultHost() && p.definition.DefaultAPI != "" {
		return p.definition.DefaultAPI, nil
	}
	return "https://" + host + p.definition.APIPath, nil
}

func (p *Provider[T]) APIHeaders(token string) (http.Header, error) {
	if len(token) > 8192 || strings.ContainsFunc(token, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) {
		return nil, gitprovider.ErrInput
	}
	result := http.Header{"User-Agent": {"molecule-dev"}}
	if p.definition.Accept != "" {
		result.Set("Accept", p.definition.Accept)
	}
	if token != "" {
		result.Set("Authorization", p.definition.Scheme+" "+token)
	}
	return result, nil
}

func (p *Provider[T]) ListRepositories(ctx context.Context, input gitprovider.ListInput) ([]gitprovider.Repository, error) {
	if input.Page == 0 {
		input.Page = 1
	}
	if input.PerPage == 0 {
		input.PerPage = 30
	}
	if input.Page < 1 || input.PerPage < 1 || input.PerPage > 100 || input.Token == "" {
		return nil, gitprovider.ErrInput
	}
	host, err := p.host(input.Host)
	if err != nil {
		return nil, err
	}
	base, err := p.APIBaseForHost(host)
	if err != nil {
		return nil, err
	}
	query := maps.Clone(p.definition.ListQuery)
	if query == nil {
		query = make(url.Values)
	}
	query.Set("page", strconv.Itoa(input.Page))
	query.Set(p.definition.PageSize, strconv.Itoa(input.PerPage))
	var wire []T
	if p.definition.Wrapped {
		var wrapped struct{ Repositories []T }
		_, err = p.fetch(ctx, base+p.definition.ListPath, input.Token, query, &wrapped)
		wire = wrapped.Repositories
	} else {
		_, err = p.fetch(ctx, base+p.definition.ListPath, input.Token, query, &wire)
	}
	if err != nil {
		return nil, err
	}
	result := make([]gitprovider.Repository, 0, len(wire))
	for _, item := range wire {
		if repository := p.definition.Normalize(item, host); repository != nil {
			result = append(result, *repository)
		}
	}
	return result, nil
}

func PathSegments(input string) ([]string, bool) {
	if input == "" || len(input) > 2048 || strings.ContainsFunc(input, unicode.IsControl) || strings.ContainsRune(input, '\\') {
		return nil, false
	}
	parts := strings.Split(input, "/")
	if len(parts) < 2 || slices.Contains(parts, ".") || slices.Contains(parts, "..") || slices.Contains(parts, "") {
		return nil, false
	}
	return parts, true
}

func EncodePath(parts []string) string {
	encoded := make([]string, 0, len(parts))
	for _, part := range parts {
		encoded = append(encoded, url.PathEscape(part))
	}
	return strings.Join(encoded, "/")
}

func (p *Provider[T]) GetRepository(ctx context.Context, input gitprovider.LookupInput) (*gitprovider.Repository, error) {
	parts, ok := PathSegments(input.Path)
	if !ok {
		return nil, gitprovider.ErrInput
	}
	host, err := p.host(input.Host)
	if err != nil {
		return nil, err
	}
	base, err := p.APIBaseForHost(host)
	if err != nil {
		return nil, err
	}
	if p.definition.SinglePathSegment {
		parts = []string{input.Path}
	}
	address := base + p.definition.LookupPath + EncodePath(parts)
	var wire T
	if p.definition.Wrapped {
		var envelope struct{ Repository json.RawMessage }
		var raw json.RawMessage
		status, err := p.fetch(ctx, address, input.Token, p.definition.LookupQuery, &raw)
		if status == http.StatusNotFound {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal(raw, &envelope); err != nil {
			return nil, gitprovider.ErrOutput
		}
		if len(envelope.Repository) != 0 && string(envelope.Repository) != "null" {
			raw = envelope.Repository
		}
		if err := json.Unmarshal(raw, &wire); err != nil {
			return nil, gitprovider.ErrOutput
		}
	} else {
		status, err := p.fetch(ctx, address, input.Token, p.definition.LookupQuery, &wire)
		if status == http.StatusNotFound {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
	}
	return p.definition.Normalize(wire, host), nil
}

func (p *Provider[T]) fetch(ctx context.Context, address, token string, query url.Values, result any) (int, error) {
	header, err := p.APIHeaders(token)
	if err != nil {
		return 0, err
	}
	response, err := p.client.Do(ctx, httpclient.Request{URL: address, Query: query, Header: header, Timeout: 15 * time.Second})
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	if err != nil || response.Status < 200 || response.Status >= 300 {
		return response.Status, fmt.Errorf("%w (status %d)", gitprovider.ErrUpstream, response.Status)
	}
	if json.Unmarshal(response.Body, result) != nil {
		return response.Status, gitprovider.ErrOutput
	}
	return response.Status, nil
}

func Cloneable(repo gitprovider.Repository) *gitprovider.Repository {
	if _, ok := PathSegments(repo.FullName); !ok {
		return nil
	}
	address, err := url.Parse(repo.URL)
	if err != nil || address.Scheme != "https" || address.Hostname() == "" || address.User != nil ||
		address.RawQuery != "" || address.Fragment != "" || address.Path == "" {
		return nil
	}
	return &repo
}

func Private(visibility *string) *bool {
	if visibility == nil {
		return nil
	}
	isPrivate := *visibility != "public"
	return &isPrivate
}
