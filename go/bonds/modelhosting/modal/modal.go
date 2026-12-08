// Package modal deploys model endpoints with the Modal CLI and Python client.
package modal

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/modelhosting"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	TokenID               string `json:"-"`
	TokenSecret           string `json:"-"`
	Workspace             string
	Environment           string
	EnvironmentSuffix     string
	ProxyTokenID          string `json:"-"`
	ProxyTokenSecret      string `json:"-"`
	ModalBin              string
	PythonBin             string
	AddPython             string
	StartupTimeoutSeconds int
	PollInterval          time.Duration
	Runner                Runner
	HealthClient          httpclient.Client
}

func (Config) String() string       { return "Modal configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type managedEndpoint struct {
	region      string
	accelerator modelhosting.Accelerator
	scaling     modelhosting.Scaling
	access      modelhosting.Access
}

type Provider struct {
	config Config
	mu     sync.RWMutex
	known  map[string]managedEndpoint
}

var _ modelhosting.Provider = (*Provider)(nil)
var scope = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$`)

func New(cfg Config) (*Provider, error) {
	for _, entry := range []struct {
		field *string
		env   string
	}{{&cfg.TokenID, "MODAL_TOKEN_ID"}, {&cfg.TokenSecret, "MODAL_TOKEN_SECRET"}, {&cfg.Workspace, "MODAL_WORKSPACE"},
		{&cfg.Environment, "MODAL_ENVIRONMENT"}, {&cfg.EnvironmentSuffix, "MODAL_ENVIRONMENT_SUFFIX"},
		{&cfg.ProxyTokenID, "MODAL_PROXY_TOKEN_ID"}, {&cfg.ProxyTokenSecret, "MODAL_PROXY_TOKEN_SECRET"}} {
		if *entry.field == "" {
			*entry.field = os.Getenv(entry.env)
		}
	}
	if !validToken(cfg.TokenID) || !validToken(cfg.TokenSecret) || cfg.Workspace == "" {
		return nil, modelhosting.ErrNoProvider
	}
	if !scope.MatchString(cfg.Workspace) || cfg.Environment != "" && !scope.MatchString(cfg.Environment) ||
		cfg.EnvironmentSuffix != "" && !scope.MatchString(cfg.EnvironmentSuffix) || cfg.AddPython != "" && !pythonVersion.MatchString(cfg.AddPython) ||
		cfg.PollInterval < 0 || cfg.StartupTimeoutSeconds < 0 || cfg.StartupTimeoutSeconds > 3600 {
		return nil, modelhosting.ErrSpec
	}
	if (cfg.ProxyTokenID != "" || cfg.ProxyTokenSecret != "") && (!validToken(cfg.ProxyTokenID) || !validToken(cfg.ProxyTokenSecret)) {
		return nil, modelhosting.ErrNoProvider
	}
	if cfg.ModalBin == "" {
		cfg.ModalBin = "modal"
	}
	if cfg.PythonBin == "" {
		cfg.PythonBin = "python3"
	}
	if cfg.StartupTimeoutSeconds == 0 {
		cfg.StartupTimeoutSeconds = 600
	}
	if cfg.PollInterval == 0 {
		cfg.PollInterval = 5 * time.Second
	}
	if cfg.Runner == nil {
		cfg.Runner = defaultRunner
	}
	return &Provider{config: cfg, known: make(map[string]managedEndpoint)}, nil
}

func (*Provider) Name() string { return "modal" }

func (*Provider) Capabilities() modelhosting.Capabilities {
	available := []string{"cpu"}
	for _, gpu := range accelerators {
		available = append(available, gpu.id)
	}
	return modelhosting.Capabilities{Accelerators: available, Regions: []string{"us", "eu"}, ScaleToZero: true, PlatformAuth: true,
		IdleTimeoutRange: [2]int{2, 1200}, ColdStartHint: "containers boot in about one second, plus model load"}
}

func (p *Provider) endpointURL(name string) string {
	return "https://" + p.hostname(name) + ".modal.run"
}

func (p *Provider) hostname(name string) string {
	workspace := p.config.Workspace
	if p.config.EnvironmentSuffix != "" {
		workspace += "-" + p.config.EnvironmentSuffix
	}
	return workspace + "--" + name
}

func (p *Provider) Deploy(ctx context.Context, spec modelhosting.Spec, options modelhosting.DeployOptions) (modelhosting.Endpoint, error) {
	var empty modelhosting.Endpoint
	if err := modelhosting.AssertDeployable(spec, p.Capabilities()); err != nil {
		return empty, err
	}
	if spec.Access == modelhosting.Private && p.config.ProxyTokenID == "" {
		return empty, modelhosting.ErrNoProvider
	}
	if options.Timeout < 0 {
		return empty, modelhosting.ErrSpec
	}
	if len(p.hostname(spec.Name)) > 63 {
		return empty, modelhosting.ErrSpec
	}
	source, err := appSource(spec, p.config)
	if err != nil {
		return empty, err
	}
	deadline := options.Timeout
	if deadline == 0 {
		deadline = 15 * time.Minute
	}
	work, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()
	directory, err := os.MkdirTemp("", "go-modal-")
	if err != nil {
		return empty, modelhosting.ErrRemote
	}
	defer os.RemoveAll(directory)
	if err := os.WriteFile(filepath.Join(directory, "app.py"), []byte(source), 0600); err != nil {
		return empty, modelhosting.ErrRemote
	}
	if options.Progress != nil {
		options.Progress("modal: deploying " + spec.Name)
	}
	if _, err := p.run(work, p.config.ModalBin, directory, "deploy", "app.py"); err != nil {
		return empty, err
	}
	p.mu.Lock()
	p.known[spec.Name] = managedEndpoint{spec.Region, spec.Accelerator, spec.Scaling, spec.Access}
	p.mu.Unlock()
	result := modelhosting.Endpoint{ID: spec.Name, Name: spec.Name, Provider: p.Name(), URL: p.endpointURL(spec.Name),
		Status: modelhosting.Ready, Region: spec.Region, Accelerator: spec.Accelerator, Scaling: spec.Scaling}
	transport, err := vendorwire.New(result.URL, 10*time.Second, p.config.HealthClient)
	if err != nil {
		return empty, modelhosting.ErrRemote
	}
	for {
		if _, err := transport.Do(work, httpclient.Request{Method: http.MethodGet, URL: spec.HealthPath, Header: p.headers(spec.Access)}); err == nil {
			if options.Progress != nil {
				options.Progress("modal: " + spec.Name + " healthy")
			}
			return result, nil
		}
		timer := time.NewTimer(p.config.PollInterval)
		select {
		case <-timer.C:
		case <-work.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return empty, ctx.Err()
			}
			result.Status, result.Error = modelhosting.Failed, fmt.Sprintf("health path not ready after %s", deadline)
			return result, nil
		}
	}
}

func (p *Provider) endpoint(row appRow) (modelhosting.Endpoint, bool) {
	if row.State != "deployed" || !modelhosting.ValidEndpointName(row.Name) || len(p.hostname(row.Name)) > 63 {
		return modelhosting.Endpoint{}, false
	}
	result := modelhosting.Endpoint{ID: row.Name, Name: row.Name, Provider: p.Name(), URL: p.endpointURL(row.Name), Status: modelhosting.Ready,
		Accelerator: modelhosting.Accelerator{Kind: modelhosting.CPU}, Scaling: modelhosting.Scaling{MaxInstances: 1, IdleTimeoutSeconds: 60}, CreatedAt: row.CreatedAt}
	p.mu.RLock()
	known, exists := p.known[row.Name]
	p.mu.RUnlock()
	if exists {
		result.Region, result.Accelerator, result.Scaling = known.region, known.accelerator, known.scaling
	}
	return result, true
}

func (p *Provider) Get(ctx context.Context, id string) (*modelhosting.Endpoint, error) {
	if !modelhosting.ValidEndpointName(id) {
		return nil, modelhosting.ErrSpec
	}
	rows, err := p.listApps(ctx)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if row.Name == id {
			if endpoint, ok := p.endpoint(row); ok {
				return &endpoint, nil
			}
		}
	}
	return nil, nil
}

func (p *Provider) List(ctx context.Context) ([]modelhosting.Endpoint, error) {
	rows, err := p.listApps(ctx)
	if err != nil {
		return nil, err
	}
	endpoints := make([]modelhosting.Endpoint, 0, len(rows))
	for _, row := range rows {
		if endpoint, ok := p.endpoint(row); ok {
			endpoints = append(endpoints, endpoint)
		}
	}
	return endpoints, nil
}

func (p *Provider) Scale(ctx context.Context, id string, settings modelhosting.Scaling) (modelhosting.Endpoint, error) {
	var empty modelhosting.Endpoint
	if !modelhosting.ValidEndpointName(id) {
		return empty, modelhosting.ErrSpec
	}
	if settings.Concurrency != 0 {
		return empty, modelhosting.ErrUnsupported
	}
	if err := modelhosting.ValidateScaling(settings, p.Capabilities()); err != nil {
		return empty, err
	}
	expression := fmt.Sprintf("import modal; modal.Function.from_name(%s, 'serve').update_autoscaler(min_containers=%d, max_containers=%d, scaledown_window=%d)",
		literal(id), settings.MinInstances, settings.MaxInstances, settings.IdleTimeoutSeconds)
	if _, err := p.run(ctx, p.config.PythonBin, "", "-c", expression); err != nil {
		return empty, err
	}
	endpoint, err := p.Get(ctx, id)
	if err != nil {
		return empty, err
	}
	if endpoint == nil {
		return empty, modelhosting.ErrMissing
	}
	settings.Concurrency = endpoint.Scaling.Concurrency
	endpoint.Scaling = settings
	p.mu.Lock()
	known := p.known[id]
	known.region, known.accelerator, known.scaling = endpoint.Region, endpoint.Accelerator, settings
	p.known[id] = known
	p.mu.Unlock()
	return *endpoint, nil
}

func (p *Provider) Remove(ctx context.Context, id string) error {
	if !modelhosting.ValidEndpointName(id) {
		return modelhosting.ErrSpec
	}
	endpoint, err := p.Get(ctx, id)
	if endpoint == nil || err != nil {
		return err
	}
	if _, err := p.run(ctx, p.config.ModalBin, "", "app", "stop", id); err != nil && !errors.Is(err, modelhosting.ErrMissing) {
		return err
	}
	p.mu.Lock()
	delete(p.known, id)
	p.mu.Unlock()
	return nil
}

func (p *Provider) headers(access modelhosting.Access) http.Header {
	if access == modelhosting.Public || p.config.ProxyTokenID == "" {
		return make(http.Header)
	}
	return http.Header{"Modal-Key": {p.config.ProxyTokenID}, "Modal-Secret": {p.config.ProxyTokenSecret}}
}

func (p *Provider) AuthHeaders(ctx context.Context, id string) (http.Header, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !modelhosting.ValidEndpointName(id) {
		return nil, modelhosting.ErrSpec
	}
	p.mu.RLock()
	access := p.known[id].access
	p.mu.RUnlock()
	if access == modelhosting.Private && p.config.ProxyTokenID == "" {
		return nil, modelhosting.ErrNoProvider
	}
	return p.headers(access), nil
}
