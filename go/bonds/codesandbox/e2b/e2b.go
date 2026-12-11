// Package e2b bonds the E2B sandbox control plane and guest file and process APIs.
package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const scopeLabel = "moleculeScope"
const projectLabel = "projectId"
const snapshotLabel = "moleculeSnapshot"
const envdPort = "49983"

type Config struct {
	// Scope isolates this application's sandboxes within the E2B team.
	Scope         string
	APIKey        string
	BaseURL       string
	SandboxDomain string
	// GuestURL is an optional endpoint override for trusted private proxies and tests.
	GuestURL           string
	Template           string
	PreviewPort        int
	Lifetime           time.Duration
	RequestTimeout     time.Duration
	AllowOut           []string
	AllowPublicTraffic bool
	Client             httpclient.Client
	GuestClient        httpclient.Client
}

type Provider struct {
	config        Config
	api           vendorwire.Transport
	snapshots     sync.RWMutex
	capturing     sync.Map
	snapshotUsers map[string]snapshotUser
}

var _ codesandbox.Provider = (*Provider)(nil)
var _ codesandbox.HostingProvider = (*Provider)(nil)

var segmentPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$`)
var referencePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$`)
var domainPattern = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
var envPattern = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,199}$`)

func (p *Provider) scopedName(name string) bool {
	prefix := p.config.Scope + "-"
	return strings.HasPrefix(name, prefix) && len(name) > len(prefix) && segmentPattern.MatchString(name)
}

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("E2B_API_KEY")
	}
	if config.Template == "" {
		config.Template = os.Getenv("E2B_TEMPLATE_ID")
	}
	if config.Template == "" {
		config.Template = "base"
	}
	if config.SandboxDomain == "" {
		config.SandboxDomain = "e2b.app"
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api." + config.SandboxDomain
	}
	if config.PreviewPort == 0 {
		config.PreviewPort = 5173
	}
	if config.Lifetime == 0 {
		config.Lifetime = time.Hour
	}
	if config.RequestTimeout == 0 {
		config.RequestTimeout = time.Minute
	}
	if config.APIKey == "" || strings.ContainsAny(config.APIKey, "\r\n") || !segmentPattern.MatchString(config.Scope) ||
		!domainPattern.MatchString(config.SandboxDomain) || !referencePattern.MatchString(config.Template) ||
		config.PreviewPort < 1 || config.PreviewPort > 65535 || !validLifetime(config.Lifetime) || config.RequestTimeout < 0 {
		return nil, codesandbox.ErrInput
	}
	if !validEgressDestinations(config.AllowOut) {
		return nil, codesandbox.ErrInput
	}
	config.AllowOut = slices.Clone(config.AllowOut)
	if config.Client == nil {
		var err error
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: config.BaseURL, Timeout: config.RequestTimeout, RejectRedirects: true})
		if err != nil {
			return nil, codesandbox.ErrInput
		}
	}
	api, err := vendorwire.New(config.BaseURL, config.RequestTimeout, config.Client)
	if err != nil {
		return nil, codesandbox.ErrInput
	}
	if config.GuestURL != "" {
		if _, err := vendorwire.New(config.GuestURL, config.RequestTimeout, config.GuestClient); err != nil {
			return nil, codesandbox.ErrInput
		}
	}
	return &Provider{config: config, api: api, snapshotUsers: make(map[string]snapshotUser)}, nil
}

func (*Provider) Name() string { return "e2b" }

func (*Provider) HostingCapabilities() codesandbox.HostingCapabilities {
	return codesandbox.HostingCapabilities{}
}

type mount struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

type network struct {
	AllowOut           []string `json:"allowOut,omitempty"`
	DenyOut            []string `json:"denyOut,omitempty"`
	AllowPublicTraffic bool     `json:"allowPublicTraffic"`
}

type resumeControl struct {
	Enabled bool `json:"enabled"`
}

type sandboxLifecycle struct {
	AutoResume *bool `json:"autoResume"`
}

type createWire struct {
	Template        string            `json:"templateID"`
	Metadata        map[string]string `json:"metadata"`
	Env             map[string]string `json:"envVars,omitempty"`
	Timeout         int               `json:"timeout"`
	AutoPause       bool              `json:"autoPause"`
	AutoPauseMemory *bool             `json:"autoPauseMemory,omitempty"`
	AutoResume      *resumeControl    `json:"autoResume"`
	AllowInternet   *bool             `json:"allow_internet_access,omitempty"`
	Network         network           `json:"network"`
	Mounts          []mount           `json:"volumeMounts,omitempty"`
}

type sandboxWire struct {
	ID           string            `json:"sandboxID"`
	Template     string            `json:"templateID"`
	Alias        string            `json:"alias"`
	Domain       string            `json:"domain"`
	GuestToken   string            `json:"envdAccessToken"`
	GuestVersion string            `json:"envdVersion"`
	State        string            `json:"state"`
	Metadata     map[string]string `json:"metadata"`
	StartedAt    time.Time         `json:"startedAt"`
	EndsAt       time.Time         `json:"endAt"`
	Mounts       []mount           `json:"volumeMounts"`
	Lifecycle    *sandboxLifecycle `json:"lifecycle"`
	Network      *network          `json:"network"`
}

func validLifetime(value time.Duration) bool {
	return value >= time.Second && value <= 24*time.Hour
}

func seconds(value time.Duration) int { return int((value + time.Second - 1) / time.Second) }

func validPath(value string) bool {
	return strings.HasPrefix(value, "/") && path.Clean(value) == value && len(value) <= 4096 && !strings.ContainsRune(value, 0)
}

func validEnvironment(environment map[string]string) bool {
	for key, value := range environment {
		if !envPattern.MatchString(key) || len(value) > 32768 || strings.ContainsRune(value, 0) {
			return false
		}
	}
	return len(environment) <= 128
}

func failure(err error) error {
	var upstream *vendorwire.Failure
	if errors.As(err, &upstream) {
		if upstream.Status == http.StatusNotFound {
			return codesandbox.ErrNotFound
		}
		return &vendorwire.Failure{Status: upstream.Status, Cause: codesandbox.ErrUpstream}
	}
	return err
}

func (p *Provider) send(ctx context.Context, method, endpoint string, query url.Values, body any, headers http.Header) (httpclient.Response, error) {
	if headers == nil {
		headers = make(http.Header)
	}
	headers.Set("X-API-Key", p.config.APIKey)
	headers.Set("Accept", "application/json")
	reply, err := p.api.Do(ctx, httpclient.Request{Method: method, URL: endpoint, Query: query, Body: body, Header: headers})
	return reply, failure(err)
}

func (p *Provider) lookup(ctx context.Context, id string) (sandboxWire, error) {
	if err := p.waitForCapture(ctx, id); err != nil {
		return sandboxWire{}, err
	}
	return p.lookupRecord(ctx, id)
}

func (p *Provider) lookupRecord(ctx context.Context, id string) (sandboxWire, error) {
	if !segmentPattern.MatchString(id) {
		return sandboxWire{}, codesandbox.ErrNotFound
	}
	reply, err := p.send(ctx, http.MethodGet, "/sandboxes/"+id, nil, nil, nil)
	if err != nil {
		return sandboxWire{}, err
	}
	var result sandboxWire
	if json.Unmarshal(reply.Body, &result) != nil || result.ID != id {
		return sandboxWire{}, codesandbox.ErrUpstream
	}
	if result.Metadata[scopeLabel] != p.config.Scope {
		return sandboxWire{}, codesandbox.ErrNotFound
	}
	return result, nil
}

func (p *Provider) Create(ctx context.Context, input codesandbox.Create) (codesandbox.Sandbox, error) {
	return p.create(ctx, input, p.config.AllowOut)
}

func (p *Provider) create(ctx context.Context, input codesandbox.Create, allowOut []string) (codesandbox.Sandbox, error) {
	if err := input.ValidateStartup(); err != nil {
		return nil, err
	}
	if input.Command != nil || input.Resources != (codesandbox.ResourceLimits{}) {
		return nil, codesandbox.ErrUnsupported
	}
	if !segmentPattern.MatchString(input.ProjectID) || !validEnvironment(input.Env) || len(input.Labels) > 24 ||
		(input.VolumeName == "") != (input.VolumeMountPath == "") {
		return nil, codesandbox.ErrInput
	}
	template, lifetime := input.Template, input.Lifetime
	if template == "" {
		template = p.config.Template
	}
	if lifetime == 0 {
		lifetime = p.config.Lifetime
	}
	if !referencePattern.MatchString(template) || !validLifetime(lifetime) {
		return nil, codesandbox.ErrInput
	}
	labels := map[string]string{scopeLabel: p.config.Scope, projectLabel: input.ProjectID}
	for key, value := range input.Labels {
		if key == scopeLabel || key == projectLabel || key == snapshotLabel || !referencePattern.MatchString(key) || len(value) > 256 || strings.ContainsRune(value, 0) {
			return nil, codesandbox.ErrInput
		}
		labels[key] = value
	}
	body := createWire{Template: template, Metadata: labels, Env: maps.Clone(input.Env), Timeout: seconds(lifetime),
		AutoPause: !input.Ephemeral, AutoResume: &resumeControl{Enabled: false}, Network: network{AllowPublicTraffic: p.config.AllowPublicTraffic}}
	if body.AutoPause {
		memory := true
		body.AutoPauseMemory = &memory
	}
	if len(allowOut) == 0 {
		allow := false
		body.AllowInternet = &allow
	} else {
		body.Network.AllowOut = allowOut
		body.Network.DenyOut = []string{denyAllEgress}
	}
	if input.VolumeName != "" {
		if !p.scopedName(input.VolumeName) || !validPath(input.VolumeMountPath) || input.VolumeMountPath == "/" {
			return nil, codesandbox.ErrInput
		}
		body.Mounts = []mount{{Name: input.VolumeName, Path: input.VolumeMountPath}}
	}
	name := templateName(template)
	trackSnapshot := p.scopedName(name)
	if trackSnapshot {
		// A successfully created VM can take time to appear in E2B's inventory.
		p.snapshots.Lock()
		defer p.snapshots.Unlock()
		labels[snapshotLabel] = name
	}
	reply, err := p.send(ctx, http.MethodPost, "/v2/sandboxes", nil, body, http.Header{"Idempotency-Key": {uuid.New()}})
	if err != nil {
		return nil, err
	}
	var result sandboxWire
	if json.Unmarshal(reply.Body, &result) != nil || !segmentPattern.MatchString(result.ID) {
		return nil, codesandbox.ErrUpstream
	}
	handle, err := p.handle(result)
	if err != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.config.RequestTimeout)
		defer cancel()
		return nil, errors.Join(err, p.destroyCreated(cleanup, result.ID))
	}
	if trackSnapshot {
		now := time.Now()
		maps.DeleteFunc(p.snapshotUsers, func(_ string, user snapshotUser) bool { return !user.expires.After(now) })
		p.snapshotUsers[result.ID] = snapshotUser{name: name, expires: now.Add(lifetime)}
	}
	return handle, nil
}

func (p *Provider) Get(ctx context.Context, id string) (codesandbox.Sandbox, error) {
	if _, err := p.lookup(ctx, id); err != nil {
		return nil, err
	}
	wire, err := p.connect(ctx, id)
	if err != nil {
		return nil, err
	}
	return p.handle(wire)
}

func (p *Provider) connect(ctx context.Context, id string) (sandboxWire, error) {
	if err := p.waitForCapture(ctx, id); err != nil {
		return sandboxWire{}, err
	}
	reply, err := p.send(ctx, http.MethodPost, "/v2/sandboxes/"+id+"/connect", nil,
		map[string]int{"timeout": seconds(p.config.Lifetime)}, nil)
	if err != nil {
		return sandboxWire{}, err
	}
	var wire sandboxWire
	if json.Unmarshal(reply.Body, &wire) != nil || wire.ID != id {
		return sandboxWire{}, codesandbox.ErrUpstream
	}
	return wire, nil
}

func (p *Provider) Describe(ctx context.Context, id string) (codesandbox.Descriptor, error) {
	wire, err := p.lookup(ctx, id)
	if err != nil {
		return codesandbox.Descriptor{}, err
	}
	return describe(wire)
}

func describe(wire sandboxWire) (codesandbox.Descriptor, error) {
	var status codesandbox.Status
	switch wire.State {
	case "running":
		status = codesandbox.Running
	case "paused":
		status = codesandbox.Sleeping
	default:
		return codesandbox.Descriptor{}, codesandbox.ErrUpstream
	}
	result := codesandbox.Descriptor{ID: wire.ID, ProjectID: wire.Metadata[projectLabel], Status: status,
		Labels: maps.Clone(wire.Metadata), Template: wire.Template, TemplateRef: wire.Template, StartedAt: wire.StartedAt, EndsAt: wire.EndsAt}
	if len(wire.Mounts) != 0 {
		result.VolumeName = wire.Mounts[0].Name
	}
	return result, nil
}

func (p *Provider) List(ctx context.Context, query codesandbox.Query) ([]codesandbox.Descriptor, error) {
	if err := query.Validate(); err != nil {
		return nil, err
	}
	filter := url.Values{scopeLabel: {p.config.Scope}}
	if query.ProjectID != "" {
		if !segmentPattern.MatchString(query.ProjectID) {
			return nil, codesandbox.ErrInput
		}
		filter.Set(projectLabel, query.ProjectID)
	}
	parameters := url.Values{"metadata": {filter.Encode()}, "limit": {"100"}}
	switch query.Status {
	case "":
	case codesandbox.Running:
		parameters.Set("state", "running")
	case codesandbox.Sleeping:
		parameters.Set("state", "paused")
	}
	result := make([]codesandbox.Descriptor, 0)
	p.snapshots.RLock()
	defer p.snapshots.RUnlock()
	err := p.visitSandboxRows(ctx, parameters, func(row sandboxWire) error {
		if query.ProjectID != "" && row.Metadata[projectLabel] != query.ProjectID {
			return nil
		}
		item, err := describe(row)
		if err != nil || !segmentPattern.MatchString(row.ID) {
			return codesandbox.ErrUpstream
		}
		if query.Matches(item) {
			result = append(result, item)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (p *Provider) visitSandboxRows(ctx context.Context, parameters url.Values, visit func(sandboxWire) error) error {
	return visitPages(ctx, p, "/v2/sandboxes", parameters, func(row sandboxWire) error {
		if row.Metadata[scopeLabel] != p.config.Scope {
			return nil
		}
		return visit(row)
	})
}

func visitPages[T any](ctx context.Context, p *Provider, endpoint string, parameters url.Values, visit func(T) error) error {
	seen := make(map[string]bool)
	for range 100 {
		reply, err := p.send(ctx, http.MethodGet, endpoint, parameters, nil, nil)
		if err != nil {
			return err
		}
		var rows []T
		if json.Unmarshal(reply.Body, &rows) != nil || rows == nil {
			return codesandbox.ErrUpstream
		}
		for _, row := range rows {
			if err := visit(row); err != nil {
				return err
			}
		}
		next := reply.Header.Get("X-Next-Token")
		if next == "" {
			return nil
		}
		if len(next) > 4096 || seen[next] {
			return codesandbox.ErrUpstream
		}
		seen[next] = true
		parameters.Set("nextToken", next)
	}
	return codesandbox.ErrUpstream
}

func (p *Provider) destroyCreated(ctx context.Context, id string) error {
	_, err := p.send(ctx, http.MethodDelete, "/sandboxes/"+id, nil, nil, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (p *Provider) Destroy(ctx context.Context, id string) error {
	_, err := p.lookup(ctx, id)
	if err == nil {
		err = p.destroyCreated(ctx, id)
	}
	if err != nil && !errors.Is(err, codesandbox.ErrNotFound) {
		return err
	}
	p.snapshots.Lock()
	delete(p.snapshotUsers, id)
	p.snapshots.Unlock()
	return nil
}
