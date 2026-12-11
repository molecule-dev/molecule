// Package flyio provisions private per-project Fly Machines sandboxes.
package flyio

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const metadataPrefix = "molecule-sandbox."

type Config struct {
	Token        string `json:"-"`
	APIURL       string
	Organization string
	AppPrefix    string
	Region       string
	BaseImage    string
	CPUs         int
	MemoryMB     int
	Public       bool
	PreviewPort  int
	WaitTimeout  time.Duration
	Client       httpclient.Client
}

func (Config) String() string       { return "Fly Machines configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type Provider struct {
	config Config
	wire   vendorwire.Transport
}

var _ codesandbox.Provider = (*Provider)(nil)
var dnsName = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
var machineID = regexp.MustCompile(`^[a-f0-9]{8,32}$`)
var regionID = regexp.MustCompile(`^[a-z]{3}$`)
var envName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,127}$`)

func New(cfg Config) (*Provider, error) {
	for _, entry := range []struct {
		field    *string
		key, def string
	}{{&cfg.Token, "FLY_API_TOKEN", os.Getenv("FLY_ACCESS_TOKEN")}, {&cfg.APIURL, "FLY_API_HOSTNAME", "https://api.machines.dev"},
		{&cfg.Organization, "FLY_ORG_SLUG", "personal"}, {&cfg.AppPrefix, "FLY_SANDBOX_APP_PREFIX", "mol-sandbox"},
		{&cfg.BaseImage, "FLY_SANDBOX_IMAGE", "registry.fly.io/molecule-sandbox:latest"}, {&cfg.Region, "FLY_SANDBOX_REGION", "iad"}} {
		if *entry.field == "" {
			*entry.field = os.Getenv(entry.key)
			if *entry.field == "" {
				*entry.field = entry.def
			}
		}
	}
	if strings.TrimSpace(cfg.Token) == "" || strings.ContainsAny(cfg.Token, "\r\n\x00") {
		return nil, codesandbox.ErrNoProvider
	}
	if cfg.CPUs == 0 {
		cfg.CPUs = 1
	}
	if cfg.MemoryMB == 0 {
		cfg.MemoryMB = 1024
	}
	if cfg.PreviewPort == 0 {
		cfg.PreviewPort = 5173
	}
	if cfg.WaitTimeout == 0 {
		cfg.WaitTimeout = 3 * time.Minute
	}
	if !dnsName.MatchString(cfg.Organization) || !dnsName.MatchString(cfg.AppPrefix) || !regionID.MatchString(cfg.Region) ||
		cfg.CPUs < 1 || cfg.CPUs > 32 || cfg.MemoryMB < 128 || cfg.MemoryMB > 131072 || cfg.PreviewPort < 1 || cfg.PreviewPort > 65535 ||
		cfg.WaitTimeout < time.Second || cfg.WaitTimeout > 15*time.Minute || strings.ContainsAny(cfg.BaseImage, " \t\r\n\x00") {
		return nil, codesandbox.ErrInput
	}
	api, err := url.Parse(cfg.APIURL)
	if err != nil {
		return nil, codesandbox.ErrInput
	}
	if api.Path == "" || api.Path == "/" {
		api.Path = "/v1"
	}
	wire, err := vendorwire.New(api.String(), 80*time.Second, cfg.Client)
	if err != nil {
		return nil, codesandbox.ErrInput
	}
	return &Provider{config: cfg, wire: wire}, nil
}

func (*Provider) Name() string { return "flyio" }

var unsafeDNS = regexp.MustCompile(`[^a-z0-9-]+`)
var multipleHyphens = regexp.MustCompile(`-+`)

func (p *Provider) namespace() string {
	return strings.TrimRight(p.config.AppPrefix[:min(42, len(p.config.AppPrefix))], "-")
}

func dnsProject(project string) string {
	return strings.Trim(multipleHyphens.ReplaceAllString(unsafeDNS.ReplaceAllString(strings.ToLower(project), "-"), "-"), "-")
}

func (p *Provider) appFor(project string) (string, error) {
	part := dnsProject(project)
	if part == "" || len(project) > 256 || strings.ContainsAny(project, "\r\n\x00") {
		return "", codesandbox.ErrInput
	}
	if app := p.config.AppPrefix + "-" + part; part == project && len(app) <= 63 {
		return app, nil
	}
	digest := sha256.Sum256([]byte(p.config.AppPrefix + "\x00" + project))
	return p.namespace() + "-" + hex.EncodeToString(digest[:10]), nil
}

func (p *Provider) appInNamespace(app string) bool {
	return dnsName.MatchString(app) && (strings.HasPrefix(app, p.config.AppPrefix+"-") || strings.HasPrefix(app, p.namespace()+"-"))
}

func (p *Provider) parseID(id string) (string, string, error) {
	app, machine, ok := strings.Cut(id, ":")
	if !ok || !p.appInNamespace(app) || !machineID.MatchString(machine) {
		return "", "", codesandbox.ErrInput
	}
	return app, machine, nil
}

func machinePath(app, machine string) string { return "/apps/" + app + "/machines/" + machine }

func (p *Provider) request(ctx context.Context, method, path string, query url.Values, input, result any) error {
	header := http.Header{"Authorization": {"Bearer " + p.config.Token}, "Accept": {"application/json"}}
	var body []byte
	if input != nil {
		var err error
		body, err = json.Marshal(input)
		if err != nil || len(body) > 256<<10 {
			return codesandbox.ErrInput
		}
		header.Set("Content-Type", "application/json")
	}
	request := httpclient.Request{Method: method, URL: path, Header: header, Query: query, Body: body}
	for attempt := 0; ; attempt++ {
		response, err := p.wire.Do(ctx, request)
		if err == nil {
			if result != nil && json.Unmarshal(response.Body, result) != nil {
				return codesandbox.ErrOutput
			}
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if response.Status == http.StatusNotFound {
			return codesandbox.ErrNotFound
		}
		if attempt == 3 || response.Status != http.StatusTooManyRequests && !(method == http.MethodGet && response.Status >= 500) {
			return &vendorwire.Failure{Status: response.Status, Cause: codesandbox.ErrUpstream}
		}
		delay := time.Second << attempt
		if retry := vendorwire.RetryAfter(response.Header.Get("Retry-After"), time.Now()); retry != nil {
			delay = min(10*time.Second, *retry)
		}
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		}
	}
}

type app struct {
	Name         string `json:"name"`
	Network      string `json:"network,omitempty"`
	Organization struct {
		Slug string `json:"slug"`
	} `json:"organization"`
}

type machine struct {
	ID        string                     `json:"id"`
	Name      string                     `json:"name"`
	State     string                     `json:"state"`
	Region    string                     `json:"region"`
	CreatedAt string                     `json:"created_at"`
	Config    map[string]json.RawMessage `json:"config"`
	Events    []machineEvent             `json:"events"`
}

type machineEvent struct {
	Type      string          `json:"type"`
	Timestamp json.RawMessage `json:"timestamp"`
}

func firstStartedAt(events []machineEvent) time.Time {
	var first time.Time
	for _, event := range events {
		var milliseconds *float64
		if event.Type != "start" || json.Unmarshal(event.Timestamp, &milliseconds) != nil ||
			milliseconds == nil || *milliseconds < -8.64e15 || *milliseconds > 8.64e15 {
			continue
		}
		started := time.UnixMilli(int64(*milliseconds)).UTC()
		if first.IsZero() || started.Before(first) {
			first = started
		}
	}
	return first
}

func (p *Provider) ensureApp(ctx context.Context, name, project string) error {
	var existing app
	err := p.request(ctx, http.MethodGet, "/apps/"+name, nil, nil, &existing)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return p.request(ctx, http.MethodPost, "/apps", nil, map[string]string{"name": name, "org_slug": p.config.Organization, "network": name}, nil)
	}
	if err != nil {
		return err
	}
	if existing.Name != name || existing.Network != "" && existing.Network != name || existing.Organization.Slug != "" && existing.Organization.Slug != p.config.Organization {
		return codesandbox.ErrInput
	}
	if existing.Network == name {
		return nil
	}
	var owned []machine
	if err := p.request(ctx, http.MethodGet, "/apps/"+name+"/machines", nil, nil, &owned); err != nil {
		return err
	}
	for _, entry := range owned {
		if descriptor, ok := p.descriptor(name, entry); ok && descriptor.ProjectID == project {
			return nil
		}
	}
	return codesandbox.ErrUnsupported
}

func (p *Provider) Create(ctx context.Context, options codesandbox.Create) (codesandbox.Sandbox, error) {
	if err := options.ValidateStartup(); err != nil {
		return nil, err
	}
	if options.Resources != (codesandbox.ResourceLimits{}) {
		return nil, codesandbox.ErrUnsupported
	}
	appName, err := p.appFor(options.ProjectID)
	if err != nil || !validEnvironment(options.Env) || len(options.Labels) > 128 || options.Lifetime < 0 || options.Lifetime > 30*24*time.Hour {
		return nil, codesandbox.ErrInput
	}
	if options.Template != "" || options.VolumeName != "" || options.VolumeMountPath != "" {
		return nil, codesandbox.ErrUnsupported
	}
	if err := p.ensureApp(ctx, appName, options.ProjectID); err != nil {
		return nil, err
	}
	attempt := "go-" + uuid.NewString()
	metadata := make(map[string]string, len(options.Labels)+5)
	maps.Copy(metadata, options.Labels)
	metadata[metadataPrefix+"managed"] = "true"
	metadata[metadataPrefix+"projectId"] = options.ProjectID
	metadata[metadataPrefix+"createAttempt"] = attempt
	if options.Lifetime > 0 {
		metadata[metadataPrefix+"expiresAt"] = time.Now().UTC().Add(options.Lifetime).Format(time.RFC3339Nano)
	}
	definition := map[string]any{"image": p.config.BaseImage, "env": options.Env, "metadata": metadata, "auto_destroy": options.Ephemeral,
		"guest": map[string]any{"cpus": p.config.CPUs, "cpu_kind": "shared", "memory_mb": p.config.MemoryMB}, "restart": map[string]string{"policy": "no"}}
	if options.Command != nil {
		definition["init"] = map[string][]string{"exec": options.Command}
	}
	if options.RestartPolicy != "" {
		definition["restart"] = map[string]string{"policy": string(options.RestartPolicy)}
	}
	if p.config.Public {
		definition["services"] = []map[string]any{{"protocol": "tcp", "internal_port": p.config.PreviewPort,
			"ports": []map[string]any{{"port": 80, "handlers": []string{"http"}}, {"port": 443, "handlers": []string{"tls", "http"}}}}}
	}
	var created machine
	path := "/apps/" + appName + "/machines"
	if err := p.request(ctx, http.MethodPost, path, nil, map[string]any{"name": attempt, "region": p.config.Region, "config": definition}, &created); err != nil {
		return nil, err
	}
	if !machineID.MatchString(created.ID) {
		return nil, codesandbox.ErrOutput
	}
	result := &sandbox{provider: p, app: appName, machine: created.ID}
	if created.State != "started" {
		if err := result.wait(ctx, "started"); err != nil {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			return nil, errors.Join(err, p.Destroy(cleanup, result.ID()))
		}
	}
	return result, nil
}

func validEnvironment(values map[string]string) bool {
	if len(values) > 128 {
		return false
	}
	for name, value := range values {
		if !envName.MatchString(name) || strings.ContainsRune(value, 0) || len(value) > 8192 {
			return false
		}
	}
	return true
}

func (p *Provider) descriptor(app string, input machine) (codesandbox.Descriptor, bool) {
	var metadata map[string]string
	if input.State == "destroyed" || !machineID.MatchString(input.ID) || json.Unmarshal(input.Config["metadata"], &metadata) != nil ||
		metadata[metadataPrefix+"managed"] != "true" {
		return codesandbox.Descriptor{}, false
	}
	project := metadata[metadataPrefix+"projectId"]
	expected, err := p.appFor(project)
	if err != nil || app != expected && app != p.config.AppPrefix+"-"+dnsProject(project) {
		return codesandbox.Descriptor{}, false
	}
	status := codesandbox.Stopped
	switch input.State {
	case "started":
		status = codesandbox.Running
	case "suspended", "suspending":
		status = codesandbox.Sleeping
	case "creating", "starting", "restarting", "updating", "replacing", "migrated":
		status = codesandbox.Creating
	}
	labels := make(map[string]string)
	for key, value := range metadata {
		if !strings.HasPrefix(key, metadataPrefix) {
			labels[key] = value
		}
	}
	created, _ := time.Parse(time.RFC3339Nano, input.CreatedAt)
	expires, _ := time.Parse(time.RFC3339Nano, metadata[metadataPrefix+"expiresAt"])
	template := metadata[metadataPrefix+"templateId"]
	templateRef := template
	if templateRef == "" {
		_ = json.Unmarshal(input.Config["image"], &templateRef)
	}
	return codesandbox.Descriptor{ID: app + ":" + input.ID, ProjectID: project, Status: status, Labels: labels,
		CreatedAt: created, StartedAt: firstStartedAt(input.Events), EndsAt: expires,
		Template: template, TemplateRef: templateRef, VolumeName: metadata[metadataPrefix+"volumeName"]}, true
}

func (p *Provider) entry(ctx context.Context, id string) (*sandbox, codesandbox.Descriptor, error) {
	appName, idPart, err := p.parseID(id)
	if err != nil {
		return nil, codesandbox.Descriptor{}, err
	}
	var item machine
	if err := p.request(ctx, http.MethodGet, machinePath(appName, idPart), nil, nil, &item); err != nil {
		return nil, codesandbox.Descriptor{}, err
	}
	descriptor, managed := p.descriptor(appName, item)
	if !managed || item.ID != idPart {
		return nil, codesandbox.Descriptor{}, codesandbox.ErrNotFound
	}
	return &sandbox{provider: p, app: appName, machine: idPart}, descriptor, nil
}

func (p *Provider) Get(ctx context.Context, id string) (codesandbox.Sandbox, error) {
	result, _, err := p.entry(ctx, id)
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (p *Provider) Describe(ctx context.Context, id string) (codesandbox.Descriptor, error) {
	_, result, err := p.entry(ctx, id)
	return result, err
}

func (p *Provider) Destroy(ctx context.Context, id string) error {
	result, _, err := p.entry(ctx, id)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	err = p.request(ctx, http.MethodDelete, result.path(), url.Values{"force": {"true"}}, nil, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (p *Provider) List(ctx context.Context, filter codesandbox.Query) ([]codesandbox.Descriptor, error) {
	if err := filter.Validate(); err != nil {
		return nil, err
	}
	results := make([]codesandbox.Descriptor, 0)
	var list []string
	if filter.ProjectID != "" {
		name, err := p.appFor(filter.ProjectID)
		if err != nil {
			return nil, err
		}
		list = []string{name}
	} else {
		var err error
		list, err = p.listApps(ctx)
		if err != nil {
			return nil, err
		}
	}
	for _, name := range list {
		var machines []machine
		err := p.request(ctx, http.MethodGet, "/apps/"+name+"/machines", nil, nil, &machines)
		if errors.Is(err, codesandbox.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, item := range machines {
			if record, ok := p.descriptor(name, item); ok && filter.Matches(record) {
				results = append(results, record)
			}
		}
	}
	return results, nil
}

func (p *Provider) listApps(ctx context.Context) ([]string, error) {
	query := url.Values{"org_slug": {p.config.Organization}, "limit": {"200"}}
	var names []string
	seen := make(map[string]bool)
	for range 50 {
		var reply struct {
			Apps []app  `json:"apps"`
			Next string `json:"next_cursor"`
		}
		if err := p.request(ctx, http.MethodGet, "/apps", query, nil, &reply); err != nil {
			return nil, err
		}
		for _, entry := range reply.Apps {
			if p.appInNamespace(entry.Name) {
				names = append(names, entry.Name)
			}
		}
		if reply.Next == "" {
			return names, nil
		}
		if seen[reply.Next] || len(reply.Next) > 4096 {
			return nil, codesandbox.ErrOutput
		}
		seen[reply.Next] = true
		query.Set("cursor", reply.Next)
	}
	return nil, codesandbox.ErrOutput
}
