// Package flyio provisions private per-project Fly Machines sandboxes.
package flyio

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const metadataPrefix = "molecule-sandbox."

type Config struct {
	Token                   string `json:"-"`
	APIURL                  string
	Organization            string
	AppPrefix               string
	AppPerProject           *bool
	SharedAppName           string
	Network                 string
	Region                  string
	BaseImage               string
	CPUs                    int
	CPUKind                 string
	MemoryMB                int
	DefaultVolumeGB         int
	Public                  bool
	PreviewPort             int
	PreviewURLTemplate      string
	Autostop                codesandbox.IdleAction
	AssignSharedIPv4        bool
	IPAssignmentType        string
	EgressAllowedPorts      []int
	EgressPolicyName        string
	EgressProbeTargets      string
	EgressProbeTimeout      time.Duration
	EgressProbeImage        string
	PrivateServices         []PrivateServiceConfig
	PrivateServicesByRegion map[string][]PrivateServiceConfig
	PrivateIPAssignmentType string
	TemplateBucket          string
	TemplateEndpoint        string
	TemplateRegion          string
	TemplateAccessKeyID     string `json:"-"`
	TemplateSecretAccessKey string `json:"-"`
	TemplateSessionToken    string `json:"-"`
	TemplatePrefix          string
	TemplateForcePathStyle  bool
	TemplateURLExpiry       time.Duration
	TemplateTransferTimeout time.Duration
	TemplateMaxArchiveBytes int64
	TemplateStore           ObjectStore
	CreateAttemptJournal    CreateAttemptJournal
	WaitTimeout             time.Duration
	Client                  httpclient.Client
}

func (Config) String() string       { return "Fly Machines configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type Provider struct {
	config        Config
	wire          vendorwire.Transport
	appPerProject bool
	store         ObjectStore
}

var (
	_ codesandbox.Provider           = (*Provider)(nil)
	_ codesandbox.HostingProvider    = (*Provider)(nil)
	_ codesandbox.IdlePolicyProvider = (*Provider)(nil)
	_ codesandbox.Activator          = (*Provider)(nil)
	_ codesandbox.TemplateProvider   = (*Provider)(nil)
	_ codesandbox.EgressVerifier     = (*Provider)(nil)
)

var dnsName = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
var machineID = regexp.MustCompile(`^[a-f0-9]{8,32}$`)
var regionID = regexp.MustCompile(`^[a-z]{3}$`)
var envName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,127}$`)
var volumeNameSyntax = regexp.MustCompile(`^[a-z0-9_]{1,30}$`)

type flyAPIError struct {
	failure *vendorwire.Failure
	body    string
}

func (e *flyAPIError) Error() string { return e.failure.Error() }
func (e *flyAPIError) Unwrap() error { return e.failure }

func httpStatusOf(err error) int {
	var upstream *vendorwire.Failure
	if errors.As(err, &upstream) {
		return upstream.Status
	}
	return 0
}

func apiErrorBody(err error) string {
	var ae *flyAPIError
	if errors.As(err, &ae) {
		return ae.body
	}
	return ""
}

func New(cfg Config) (*Provider, error) {
	for _, entry := range []struct {
		field    *string
		key, def string
	}{
		{&cfg.Token, "FLY_API_TOKEN", os.Getenv("FLY_ACCESS_TOKEN")},
		{&cfg.APIURL, "FLY_API_HOSTNAME", "https://api.machines.dev"},
		{&cfg.Organization, "FLY_ORG_SLUG", "personal"},
		{&cfg.AppPrefix, "FLY_SANDBOX_APP_PREFIX", "mol-sandbox"},
		{&cfg.BaseImage, "FLY_SANDBOX_IMAGE", "registry.fly.io/molecule-sandbox:latest"},
		{&cfg.Region, "FLY_SANDBOX_REGION", "iad"},
	} {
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
	if cfg.CPUKind == "" {
		cfg.CPUKind = codesandbox.CPUKindShared
	}
	if cfg.MemoryMB == 0 {
		cfg.MemoryMB = 1024
	}
	if cfg.DefaultVolumeGB == 0 {
		cfg.DefaultVolumeGB = 10
	}
	if cfg.PreviewPort == 0 {
		cfg.PreviewPort = 5173
	}
	if cfg.Autostop == "" {
		cfg.Autostop = codesandbox.IdleOff
	}
	if cfg.IPAssignmentType == "" {
		cfg.IPAssignmentType = "shared_v4"
	}
	if cfg.WaitTimeout == 0 {
		cfg.WaitTimeout = 3 * time.Minute
	}
	appPerProject := true
	if cfg.AppPerProject != nil {
		appPerProject = *cfg.AppPerProject
	}
	if !appPerProject {
		if strings.EqualFold(strings.TrimSpace(os.Getenv("NODE_ENV")), "production") {
			return nil, fmt.Errorf("%w: shared-app mode is disallowed in production", codesandbox.ErrInput)
		}
		if !dnsName.MatchString(cfg.SharedAppName) {
			return nil, codesandbox.ErrInput
		}
	}
	if !dnsName.MatchString(cfg.Organization) || !dnsName.MatchString(cfg.AppPrefix) || !regionID.MatchString(cfg.Region) ||
		cfg.CPUs < 1 || cfg.CPUs > 32 || cfg.MemoryMB < 128 || cfg.MemoryMB > 131072 ||
		(cfg.CPUKind != codesandbox.CPUKindShared && cfg.CPUKind != codesandbox.CPUKindPerformance) ||
		!cfg.Autostop.Valid() || cfg.DefaultVolumeGB < 1 || cfg.DefaultVolumeGB > 500 ||
		cfg.PreviewPort < 1 || cfg.PreviewPort > 65535 ||
		cfg.WaitTimeout < time.Second || cfg.WaitTimeout > 15*time.Minute ||
		strings.ContainsAny(cfg.BaseImage, " \t\r\n\x00") {
		return nil, codesandbox.ErrInput
	}
	for _, port := range cfg.EgressAllowedPorts {
		if port < 1 || port > 65535 {
			return nil, codesandbox.ErrInput
		}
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
	store := cfg.TemplateStore
	if store == nil && cfg.TemplateBucket != "" {
		store, err = NewS3ObjectStore(S3ObjectStoreConfig{
			Bucket:          cfg.TemplateBucket,
			Endpoint:        cfg.TemplateEndpoint,
			Region:          cfg.TemplateRegion,
			AccessKeyID:     cfg.TemplateAccessKeyID,
			SecretAccessKey: cfg.TemplateSecretAccessKey,
			SessionToken:    cfg.TemplateSessionToken,
			Prefix:          cfg.TemplatePrefix,
			ForcePathStyle:  cfg.TemplateForcePathStyle,
		})
		if err != nil {
			return nil, err
		}
	}
	cfg.EgressAllowedPorts = slices.Clone(cfg.EgressAllowedPorts)
	cfg.PrivateServices = slices.Clone(cfg.PrivateServices)
	return &Provider{
		config:        cfg,
		wire:          wire,
		appPerProject: appPerProject,
		store:         store,
	}, nil
}

func (*Provider) Name() string { return "flyio" }
func (*Provider) HostingCapabilities() codesandbox.HostingCapabilities {
	return codesandbox.HostingCapabilities{LongLived: true, Routable: true}
}
func (p *Provider) DefaultIdleAction() codesandbox.IdleAction { return p.config.Autostop }

// MapMachineState maps a Fly Machines lifecycle state to a core codesandbox.Status.
func MapMachineState(state string) codesandbox.Status {
	switch state {
	case "started":
		return codesandbox.Running
	case "suspended", "suspending":
		return codesandbox.Sleeping
	case "creating", "starting", "restarting", "updating", "replacing", "migrated":
		return codesandbox.Creating
	default:
		return codesandbox.Stopped
	}
}

// FormatFlyID builds the canonical "<app>:<machineId>" sandbox identifier.
func FormatFlyID(appName, id string) string { return appName + ":" + id }

// ParseFlyID parses a canonical "<app>:<machineId>" sandbox identifier.
func ParseFlyID(id string) (string, string, error) {
	appName, mach, ok := strings.Cut(id, ":")
	if !ok || !dnsName.MatchString(appName) || !machineID.MatchString(mach) {
		return "", "", codesandbox.ErrInput
	}
	return appName, mach, nil
}

var unsafeDNS = regexp.MustCompile(`[^a-z0-9-]+`)
var multipleHyphens = regexp.MustCompile(`-+`)

func (p *Provider) namespace() string {
	return strings.TrimRight(p.config.AppPrefix[:min(42, len(p.config.AppPrefix))], "-")
}

func dnsProject(project string) string {
	return strings.Trim(multipleHyphens.ReplaceAllString(unsafeDNS.ReplaceAllString(strings.ToLower(project), "-"), "-"), "-")
}

func (p *Provider) appFor(project string) (string, error) {
	if !p.appPerProject {
		if strings.TrimSpace(project) == "" || len(project) > 256 || strings.ContainsAny(project, "\r\n\x00") {
			return "", codesandbox.ErrInput
		}
		return p.config.SharedAppName, nil
	}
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
	if !p.appPerProject && app == p.config.SharedAppName {
		return true
	}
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
			snippet := string(response.Body)
			if len(snippet) > 512 {
				snippet = snippet[:512]
			}
			return &flyAPIError{
				failure: &vendorwire.Failure{Status: response.Status, Cause: codesandbox.ErrUpstream},
				body:    snippet,
			}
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

type flyVolume struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	State             string `json:"state"`
	Region            string `json:"region"`
	SizeGB            int    `json:"size_gb"`
	AttachedMachineID string `json:"attached_machine_id"`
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

func (p *Provider) networkFor(appName string) string {
	if p.config.Network != "" {
		return p.config.Network
	}
	return appName
}

func (p *Provider) ensureApp(ctx context.Context, name, project string) error {
	_, err := p.ensureAppOwned(ctx, name, project)
	return err
}

func (p *Provider) ensureAppOwned(ctx context.Context, name, project string) (created bool, err error) {
	network := p.networkFor(name)
	var existing app
	err = p.request(ctx, http.MethodGet, "/apps/"+name, nil, nil, &existing)
	if errors.Is(err, codesandbox.ErrNotFound) {
		payload := map[string]string{"name": name, "org_slug": p.config.Organization, "network": network}
		if err := p.request(ctx, http.MethodPost, "/apps", nil, payload, nil); err != nil {
			if httpStatusOf(err) == http.StatusConflict || httpStatusOf(err) == http.StatusUnprocessableEntity {
				return false, p.verifyExistingApp(ctx, name, network, project)
			}
			return false, err
		}
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return false, p.verifyExistingAppInfo(ctx, existing, name, network, project)
}

func (p *Provider) verifyExistingApp(ctx context.Context, name, network, project string) error {
	var existing app
	if err := p.request(ctx, http.MethodGet, "/apps/"+name, nil, nil, &existing); err != nil {
		return err
	}
	return p.verifyExistingAppInfo(ctx, existing, name, network, project)
}

func (p *Provider) verifyExistingAppInfo(ctx context.Context, existing app, name, network, project string) error {
	if existing.Name != name || existing.Network != "" && existing.Network != network || existing.Organization.Slug != "" && existing.Organization.Slug != p.config.Organization {
		return codesandbox.ErrInput
	}
	if existing.Network == network || !p.appPerProject {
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

func sanitizeVolumeName(name string) (string, error) {
	cleaned := strings.ToLower(strings.TrimSpace(name))
	cleaned = strings.ReplaceAll(cleaned, "-", "_")
	if !volumeNameSyntax.MatchString(cleaned) {
		return "", codesandbox.ErrInput
	}
	return cleaned, nil
}

func (p *Provider) ensureVolume(ctx context.Context, appName, rawName, region string, sizeGB int, guest map[string]any) (string, error) {
	volName, err := sanitizeVolumeName(rawName)
	if err != nil {
		return "", err
	}
	var existing []flyVolume
	if err := p.request(ctx, http.MethodGet, "/apps/"+appName+"/volumes", nil, nil, &existing); err != nil && !errors.Is(err, codesandbox.ErrNotFound) {
		return "", err
	}
	for _, v := range existing {
		if v.Name == volName && v.Region == region && v.State != "destroyed" && v.State != "destroying" && v.AttachedMachineID == "" {
			return v.ID, nil
		}
	}
	if sizeGB <= 0 {
		sizeGB = p.config.DefaultVolumeGB
	}
	var created flyVolume
	req := map[string]any{
		"name":      volName,
		"region":    region,
		"size_gb":   sizeGB,
		"encrypted": true,
		"compute":   guest,
	}
	if err := p.request(ctx, http.MethodPost, "/apps/"+appName+"/volumes", nil, req, &created); err != nil {
		return "", err
	}
	if created.ID == "" {
		return "", codesandbox.ErrOutput
	}
	return created.ID, nil
}

func isTransientMachineCreateError(err error) bool {
	status := httpStatusOf(err)
	body := strings.ToLower(apiErrorBody(err))
	switch status {
	case http.StatusBadRequest:
		return strings.Contains(body, "volume") && strings.Contains(body, "not found")
	case http.StatusNotFound:
		return true
	case http.StatusPreconditionFailed:
		return strings.Contains(body, "already claimed") ||
			strings.Contains(body, "volume_placement_capacity") ||
			strings.Contains(body, "volume")
	default:
		return errors.Is(err, codesandbox.ErrNotFound)
	}
}

func (p *Provider) Create(ctx context.Context, options codesandbox.Create) (codesandbox.Sandbox, error) {
	if err := options.ValidateStartup(); err != nil {
		return nil, err
	}
	appName, err := p.appFor(options.ProjectID)
	if err != nil || !validEnvironment(options.Env) || !validEnvironment(options.SelfDeliveredEnv) ||
		len(options.Labels) > 128 || options.Lifetime < 0 || options.Lifetime > 30*24*time.Hour {
		return nil, codesandbox.ErrInput
	}
	region := p.config.Region
	if options.Region != "" {
		if !regionID.MatchString(options.Region) {
			return nil, codesandbox.ErrInput
		}
		region = options.Region
	}
	image := p.config.BaseImage
	if options.Image != "" {
		if strings.ContainsAny(options.Image, " \t\r\n\x00") {
			return nil, codesandbox.ErrInput
		}
		image = options.Image
	}
	if options.VolumeMountPath != "" && options.VolumeName == "" {
		return nil, codesandbox.ErrInput
	}

	// Validate template existence BEFORE allocating any Fly app, IPs, or Machine.
	var tplManifest *templateManifest
	if options.Template != "" {
		store, err := p.requireTemplateStore()
		if err != nil {
			return nil, err
		}
		if err := validateTemplateID(options.Template); err != nil {
			return nil, err
		}
		m, err := p.loadManifest(ctx, store, options.Template)
		if err != nil {
			return nil, err
		}
		if m == nil {
			return nil, codesandbox.ErrNotFound
		}
		tplManifest = m
	}

	// Guest sizing from options.Resources with provider defaults.
	cpus := p.config.CPUs
	if options.Resources.CPU > 0 {
		cpus = int(math.Ceil(options.Resources.CPU))
		if cpus < 1 || cpus > 32 {
			return nil, codesandbox.ErrInput
		}
	}
	cpuKind := p.config.CPUKind
	if options.Resources.CPUKind != "" {
		cpuKind = options.Resources.CPUKind
	}
	memoryMB := p.config.MemoryMB
	if options.Resources.MemoryMB > 0 {
		memoryMB = int(options.Resources.MemoryMB)
		if memoryMB < 128 || memoryMB > 131072 {
			return nil, codesandbox.ErrInput
		}
	}
	guest := map[string]any{"cpus": cpus, "cpu_kind": cpuKind, "memory_mb": memoryMB}

	attempt := "go-" + uuid.NewString()
	network := p.networkFor(appName)
	attemptRecord := CreateAttemptRecord{
		AttemptID: attempt,
		ProjectID: options.ProjectID,
		AppName:   appName,
		Network:   network,
		StartedAt: time.Now().UTC(),
	}
	if p.config.CreateAttemptJournal != nil {
		if err := p.config.CreateAttemptJournal.Record(ctx, attemptRecord); err != nil {
			return nil, err
		}
	}

	appOwned, err := p.ensureAppOwned(ctx, appName, options.ProjectID)
	if err != nil {
		if p.config.CreateAttemptJournal != nil {
			_ = p.config.CreateAttemptJournal.Clear(context.WithoutCancel(ctx), attempt)
		}
		return nil, err
	}
	attemptRecord.AppOwned = appOwned
	if p.config.CreateAttemptJournal != nil {
		_ = p.config.CreateAttemptJournal.Update(ctx, attemptRecord)
	}

	rollback := func(cause error) (codesandbox.Sandbox, error) {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		_ = p.DestroyAttempt(cleanup, attemptRecord)
		return nil, cause
	}

	if p.config.AssignSharedIPv4 {
		if err := p.request(ctx, http.MethodPost, "/apps/"+appName+"/ip_assignments", nil, map[string]string{
			"type": p.config.IPAssignmentType,
		}, nil); err != nil && httpStatusOf(err) != http.StatusConflict {
			return rollback(err)
		}
	}

	// Allocate Flycast private routes and validate both Env and SelfDeliveredEnv against them.
	privateServices := p.privateServicesForRegion(region)
	routes, err := p.allocatePrivateRoutes(ctx, network, privateServices)
	if err != nil {
		return rollback(err)
	}
	attemptRecord.PrivateRoutes = routes
	if p.config.CreateAttemptJournal != nil && len(routes) > 0 {
		_ = p.config.CreateAttemptJournal.Update(ctx, attemptRecord)
	}
	if err := AssertPrivateRoutesForEnv(routes, options.Env, options.SelfDeliveredEnv); err != nil {
		return rollback(err)
	}

	// Apply egress network policy if configured.
	if egressPorts := p.effectiveEgressPorts(region); len(egressPorts) > 0 {
		if err := p.applyEgressPolicy(ctx, appName, egressPorts); err != nil {
			return rollback(err)
		}
	}

	metadata := make(map[string]string, len(options.Labels)+8)
	maps.Copy(metadata, options.Labels)
	metadata[metadataPrefix+"managed"] = "true"
	metadata[metadataPrefix+"projectId"] = options.ProjectID
	metadata[metadataPrefix+"createAttempt"] = attempt
	if options.Lifetime > 0 {
		metadata[metadataPrefix+"expiresAt"] = time.Now().UTC().Add(options.Lifetime).Format(time.RFC3339Nano)
	}
	if options.Template != "" {
		metadata[metadataPrefix+"templateId"] = options.Template
	}
	if len(routes) > 0 {
		if encoded, err := EncodePrivateRoutes(routes); err == nil && encoded != "" {
			metadata[metadataPrefix+"privateRoutes"] = encoded
		}
	}

	// Deliberately pass ONLY options.Env on Machine config; SelfDeliveredEnv is never persisted in Machine metadata/env.
	definition := map[string]any{
		"image":        image,
		"env":          options.Env,
		"metadata":     metadata,
		"auto_destroy": options.Ephemeral,
		"guest":        guest,
		"restart":      map[string]string{"policy": "no"},
	}
	if options.Command != nil {
		definition["init"] = map[string][]string{"exec": options.Command}
	}
	if options.RestartPolicy != "" {
		definition["restart"] = map[string]string{"policy": string(options.RestartPolicy)}
	}
	if options.VolumeName != "" {
		mountPath, err := workspace(options.VolumeMountPath, true)
		if err != nil {
			return rollback(err)
		}
		sizeGB := p.config.DefaultVolumeGB
		if options.Resources.DiskMB > 0 {
			sizeGB = max(1, int(math.Ceil(float64(options.Resources.DiskMB)/1024)))
		}
		volID, err := p.ensureVolume(ctx, appName, options.VolumeName, region, sizeGB, guest)
		if err != nil {
			return rollback(err)
		}
		definition["mounts"] = []map[string]string{{"volume": volID, "path": mountPath}}
		metadata[metadataPrefix+"volumeName"] = options.VolumeName
	}
	if p.config.Public {
		svc := map[string]any{
			"protocol":      "tcp",
			"internal_port": p.config.PreviewPort,
			"ports": []map[string]any{
				{"port": 80, "handlers": []string{"http"}},
				{"port": 443, "handlers": []string{"tls", "http"}},
			},
		}
		idleAction := options.IdleAction
		if idleAction == "" {
			idleAction = p.config.Autostop
		}
		if idleAction != "" && idleAction != codesandbox.IdleOff {
			svc["autostop"] = string(idleAction)
			svc["autostart"] = true
		}
		definition["services"] = []map[string]any{svc}
	}

	var created machine
	path := "/apps/" + appName + "/machines"
	reqPayload := map[string]any{"name": attempt, "region": region, "config": definition}
	var createErr error
	for try := 0; try < 4; try++ {
		createErr = p.request(ctx, http.MethodPost, path, nil, reqPayload, &created)
		if createErr == nil {
			break
		}
		if !isTransientMachineCreateError(createErr) || try == 3 {
			break
		}
		select {
		case <-time.After(time.Duration(try+1) * 200 * time.Millisecond):
		case <-ctx.Done():
			return rollback(ctx.Err())
		}
	}
	if createErr != nil {
		return rollback(createErr)
	}
	if !machineID.MatchString(created.ID) {
		return rollback(codesandbox.ErrOutput)
	}
	attemptRecord.MachineID = created.ID
	if p.config.CreateAttemptJournal != nil {
		_ = p.config.CreateAttemptJournal.Update(ctx, attemptRecord)
	}

	result := &sandbox{provider: p, app: appName, machine: created.ID}
	if created.State != "started" {
		if err := result.wait(ctx, "started"); err != nil {
			if p.config.CreateAttemptJournal != nil || appOwned || len(routes) > 0 {
				return rollback(err)
			}
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			return nil, errors.Join(err, p.Destroy(cleanup, result.ID()))
		}
	}

	if tplManifest != nil {
		leaseKey, err := p.acquireRestoreLease(ctx, p.store, options.Template, attempt)
		if err != nil {
			return rollback(err)
		}
		defer p.releaseRestoreLease(ctx, p.store, leaseKey)
		if err := p.restoreTemplateIntoMachine(ctx, p.store, result, tplManifest); err != nil {
			return rollback(err)
		}
	}

	if p.config.CreateAttemptJournal != nil {
		_ = p.config.CreateAttemptJournal.Clear(ctx, attempt)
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
	if err != nil || (p.appPerProject && app != expected && app != p.config.AppPrefix+"-"+dnsProject(project)) || (!p.appPerProject && app != p.config.SharedAppName) {
		return codesandbox.Descriptor{}, false
	}
	status := MapMachineState(input.State)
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
	return codesandbox.Descriptor{
		ID: app + ":" + input.ID, ProjectID: project, Status: status, Labels: labels,
		CreatedAt: created, StartedAt: firstStartedAt(input.Events), EndsAt: expires,
		Template: template, TemplateRef: templateRef, VolumeName: metadata[metadataPrefix+"volumeName"],
	}, true
}

func (p *Provider) entryWithMachine(ctx context.Context, id string) (*sandbox, codesandbox.Descriptor, machine, error) {
	appName, idPart, err := p.parseID(id)
	if err != nil {
		return nil, codesandbox.Descriptor{}, machine{}, err
	}
	var item machine
	if err := p.request(ctx, http.MethodGet, machinePath(appName, idPart), nil, nil, &item); err != nil {
		return nil, codesandbox.Descriptor{}, machine{}, err
	}
	descriptor, managed := p.descriptor(appName, item)
	if !managed || item.ID != idPart {
		return nil, codesandbox.Descriptor{}, machine{}, codesandbox.ErrNotFound
	}
	return &sandbox{provider: p, app: appName, machine: idPart}, descriptor, item, nil
}

func (p *Provider) entry(ctx context.Context, id string) (*sandbox, codesandbox.Descriptor, error) {
	box, desc, _, err := p.entryWithMachine(ctx, id)
	return box, desc, err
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
	result, _, item, err := p.entryWithMachine(ctx, id)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	var metadata map[string]string
	_ = json.Unmarshal(item.Config["metadata"], &metadata)
	err = p.request(ctx, http.MethodDelete, result.path(), url.Values{"force": {"true"}}, nil, nil)
	if err != nil && !errors.Is(err, codesandbox.ErrNotFound) {
		return err
	}
	if rawRoutes := metadata[metadataPrefix+"privateRoutes"]; rawRoutes != "" {
		if routes, decErr := DecodePrivateRoutes(rawRoutes); decErr == nil && len(routes) > 0 {
			_ = p.releasePrivateRoutes(ctx, p.networkFor(result.app), routes)
		}
	}
	return nil
}

// Activate switches a parked or running Machine to the given startup command and optional idle policy,
// ensuring it ends up running.
func (p *Provider) Activate(ctx context.Context, id string, opts codesandbox.ActivateOptions) error {
	if err := opts.Validate(); err != nil {
		return err
	}
	box, _, item, err := p.entryWithMachine(ctx, id)
	if err != nil {
		return err
	}
	if err := p.updateMachineIdleAndCommand(ctx, box, item, opts.IdleAction, opts.Command, false); err != nil {
		return err
	}
	// Ensure the activated Machine is running.
	_, desc, err := p.entry(ctx, id)
	if err != nil {
		return err
	}
	if desc.Status != codesandbox.Running {
		return box.Start(ctx)
	}
	return nil
}

func (p *Provider) updateMachineIdleAndCommand(
	ctx context.Context,
	box *sandbox,
	item machine,
	idleAction codesandbox.IdleAction,
	command []string,
	skipLaunchIfParked bool,
) error {
	cfg := make(map[string]any, len(item.Config))
	for k, raw := range item.Config {
		var val any
		if json.Unmarshal(raw, &val) == nil {
			cfg[k] = val
		}
	}

	changed := false
	if idleAction != "" {
		if services, ok := cfg["services"].([]any); ok && len(services) > 0 {
			for i, rawSvc := range services {
				svc, ok := rawSvc.(map[string]any)
				if !ok {
					continue
				}
				current, _ := svc["autostop"].(string)
				if current != string(idleAction) {
					svc["autostop"] = string(idleAction)
					svc["autostart"] = idleAction != codesandbox.IdleOff
					services[i] = svc
					changed = true
				}
			}
			cfg["services"] = services
		}
	}

	if command != nil {
		var currentExec []string
		if initMap, ok := cfg["init"].(map[string]any); ok {
			if rawExec, ok := initMap["exec"].([]any); ok {
				for _, e := range rawExec {
					if s, ok := e.(string); ok {
						currentExec = append(currentExec, s)
					}
				}
			}
		}
		if !slices.Equal(currentExec, command) {
			initMap, _ := cfg["init"].(map[string]any)
			if initMap == nil {
				initMap = make(map[string]any)
			}
			delete(initMap, "entrypoint")
			delete(initMap, "cmd")
			initMap["exec"] = command
			cfg["init"] = initMap
			changed = true
		}
	}

	if !changed {
		return nil
	}

	body := map[string]any{
		"name":   item.Name,
		"region": item.Region,
		"config": cfg,
	}
	parked := item.State == "stopped" || item.State == "suspended"
	if skipLaunchIfParked && parked {
		body["skip_launch"] = true
	}
	if err := p.request(ctx, http.MethodPost, box.path(), nil, body, nil); err != nil {
		return err
	}
	if !(skipLaunchIfParked && parked) {
		return box.wait(ctx, "started")
	}
	return nil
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
	} else if !p.appPerProject {
		list = []string{p.config.SharedAppName}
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
