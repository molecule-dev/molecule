// Package docker hosts model endpoints on a Docker Engine.
package docker

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/modelhosting"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const managedLabel = "molecule-model-hosting"
const defaultSocketPath = "/var/run/docker.sock"
const defaultPublicHost = "localhost"

type Config struct {
	Scope       string
	SocketPath  string
	APIVersion  string
	PublicHost  string
	BindAddress string
	// GPUs is a per-endpoint count. A value of -1 requests all GPUs.
	GPUs         int
	SkipPull     bool
	PollInterval time.Duration
	// EngineURL is the origin for an explicitly injected remote Engine client.
	EngineURL    string
	Engine       httpclient.Client
	HealthClient httpclient.Client
}

type Provider struct {
	config Config
	prefix string
	engine httpclient.Client
	health *http.Client
	write  sync.Mutex
}

var _ modelhosting.Provider = (*Provider)(nil)
var hostnameSyntax = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$")

func New(config Config) (*Provider, error) {
	if !scopeSyntax.MatchString(config.Scope) {
		return nil, modelhosting.ErrSpec
	}
	if config.APIVersion == "" {
		config.APIVersion = "v1.47"
	}
	if config.BindAddress == "" {
		config.BindAddress = "127.0.0.1"
	}
	if config.PublicHost == "" {
		config.PublicHost = os.Getenv("MODEL_HOST_PUBLIC_HOST")
	}
	if config.PublicHost == "" {
		config.PublicHost = defaultPublicHost
	}
	if config.GPUs == 0 {
		config.GPUs = 1
	}
	if config.PollInterval == 0 {
		config.PollInterval = 2 * time.Second
	}
	if !apiSyntax.MatchString(config.APIVersion) || net.ParseIP(config.BindAddress) == nil ||
		!hostnameSyntax.MatchString(config.PublicHost) && net.ParseIP(config.PublicHost) == nil ||
		config.GPUs < -1 || config.GPUs > 64 || config.PollInterval < 10*time.Millisecond || config.PollInterval > time.Minute {
		return nil, modelhosting.ErrSpec
	}
	if config.EngineURL == "" {
		config.EngineURL = engineOrigin
	}
	address, err := url.Parse(config.EngineURL)
	if err != nil || address.Hostname() == "" || address.User != nil || address.RawQuery != "" || address.Fragment != "" ||
		(address.Scheme != "http" && address.Scheme != "https") || address.Path != "" && address.Path != "/" {
		return nil, modelhosting.ErrSpec
	}
	config.EngineURL = strings.TrimRight(address.String(), "/")
	if config.Engine == nil {
		if config.EngineURL != engineOrigin {
			return nil, modelhosting.ErrSpec
		}
		if config.SocketPath == "" {
			config.SocketPath = os.Getenv("DOCKER_SOCKET")
		}
		if config.SocketPath == "" {
			config.SocketPath = defaultSocketPath
		}
		config.Engine, err = socketClient(config.SocketPath)
		if err != nil {
			return nil, err
		}
	}
	transport := &http.Transport{DialContext: (&net.Dialer{Timeout: 2 * time.Second}).DialContext}
	health := &http.Client{Transport: transport, Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	return &Provider{config: config, prefix: "molecule-model-" + config.Scope + "-", engine: config.Engine, health: health}, nil
}

func (*Provider) Name() string { return "docker" }

func (*Provider) Capabilities() modelhosting.Capabilities {
	return modelhosting.Capabilities{Accelerators: []string{"cpu", "nvidia"}, Regions: []string{"local", "us", "eu"},
		IdleTimeoutRange: [2]int{0, 86400}, ColdStartHint: "no cold start while running; image pull + model load on deploy"}
}

// SecretDefinitions declares the optional Docker engine and endpoint settings.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "DOCKER_SOCKET", Description: "Docker engine socket — Path to the engine socket the model containers run on. Defaults to /var/run/docker.sock.",
			HelpURL: "https://docs.docker.com/engine/security/protect-access/", Required: new(bool), Example: defaultSocketPath},
		{Key: "MODEL_HOST_PUBLIC_HOST", Description: "Model host name — The host name endpoint URLs use (the machine running the containers). Defaults to localhost.",
			HelpURL: "https://docs.docker.com/engine/network/", Required: new(bool), Example: "gpu-box.internal"},
	}
}

func (p *Provider) createBody(spec modelhosting.Spec) map[string]any {
	port := strconv.Itoa(spec.Port) + "/tcp"
	environment := make([]string, 0, len(spec.Env)+len(spec.SecretEnv))
	for _, name := range slices.Sorted(maps.Keys(spec.Env)) {
		environment = append(environment, name+"="+spec.Env[name])
	}
	for _, name := range slices.Sorted(maps.Keys(spec.SecretEnv)) {
		environment = append(environment, name+"="+spec.SecretEnv[name])
	}
	accelerator, _ := json.Marshal(spec.Accelerator)
	config := map[string]any{
		"PortBindings":  map[string][]map[string]string{port: {{"HostIp": p.config.BindAddress, "HostPort": ""}}},
		"RestartPolicy": map[string]string{"Name": "unless-stopped"}, "CapDrop": []string{"ALL"},
		"SecurityOpt": []string{"no-new-privileges"}, "PidsLimit": 256,
	}
	if spec.CPU > 0 {
		config["NanoCpus"] = int64(math.Round(spec.CPU * 1e9))
	}
	if spec.MemoryMB > 0 {
		config["Memory"] = spec.MemoryMB << 20
	}
	if spec.Accelerator.Kind == modelhosting.GPU {
		config["DeviceRequests"] = []map[string]any{{"Driver": "nvidia", "Count": p.config.GPUs, "Capabilities": [][]string{{"gpu"}}}}
	}
	body := map[string]any{
		"Image": spec.Image, "Env": environment, "ExposedPorts": map[string]struct{}{port: {}},
		"Labels": map[string]string{"managed-by": managedLabel, labelScope: p.config.Scope, labelName: spec.Name,
			labelPort: strconv.Itoa(spec.Port), labelRegion: spec.Region, labelAccelerator: string(accelerator),
			"molecule.model-hosting.health-path": spec.HealthPath},
		"HostConfig": config,
	}
	if len(spec.Command) > 0 {
		body["Cmd"] = spec.Command
	}
	return body
}

func (p *Provider) Deploy(ctx context.Context, spec modelhosting.Spec, options modelhosting.DeployOptions) (modelhosting.Endpoint, error) {
	if err := modelhosting.AssertDeployable(spec, p.Capabilities()); err != nil {
		return modelhosting.Endpoint{}, err
	}
	if spec.Scaling.MaxInstances != 1 || spec.CPU > 128 || spec.MemoryMB > 1<<20 {
		return modelhosting.Endpoint{}, modelhosting.ErrUnsupported
	}
	if len(spec.Command) > 64 {
		return modelhosting.Endpoint{}, modelhosting.ErrSpec
	}
	for _, part := range spec.Command {
		if len(part) > 16<<10 || strings.ContainsRune(part, 0) {
			return modelhosting.Endpoint{}, modelhosting.ErrSpec
		}
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 15 * time.Minute
	}
	if timeout < time.Millisecond || timeout > time.Hour {
		return modelhosting.Endpoint{}, modelhosting.ErrSpec
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if options.Progress != nil {
		options.Progress("Preparing Docker model endpoint")
	}
	published := false
	p.write.Lock()
	defer func() {
		p.write.Unlock()
		if published && options.Progress != nil {
			options.Progress("Docker model endpoint is ready")
		}
	}()
	name := p.prefix + spec.Name
	old, err := p.inspect(ctx, name)
	if err != nil && !errors.Is(err, modelhosting.ErrMissing) {
		return modelhosting.Endpoint{}, err
	}
	if !p.config.SkipPull {
		if err := p.pull(ctx, spec.Image, timeout); err != nil {
			return modelhosting.Endpoint{}, err
		}
	} else if _, err := p.request(ctx, http.MethodGet, "/images/"+url.PathEscape(spec.Image)+"/json", nil, nil, nil, 0); err != nil {
		return modelhosting.Endpoint{}, err
	}
	staging := p.prefix + "pending-" + uuid.New()
	var created struct{ ID string }
	_, err = p.request(ctx, http.MethodPost, "/containers/create", url.Values{"name": {staging}}, p.createBody(spec), &created, 0)
	if err != nil || !engineID.MatchString(created.ID) {
		return modelhosting.Endpoint{}, modelhosting.ErrRemote
	}
	defer func() {
		if !published {
			cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer stop()
			_ = p.removeOwned(cleanup, created.ID)
		}
	}()
	if _, err = p.request(ctx, http.MethodPost, "/containers/"+created.ID+"/start", nil, nil, nil, 0); err != nil {
		return modelhosting.Endpoint{}, err
	}
	endpoint, err := p.waitReady(ctx, created.ID, spec.HealthPath)
	if err != nil || endpoint.Status != modelhosting.Ready {
		return endpoint, err
	}
	if err := p.replaceName(ctx, old, created.ID, name); err != nil {
		return modelhosting.Endpoint{}, err
	}
	published = true
	if old.ID != "" {
		cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer stop()
		if err := p.removeOwned(cleanup, old.ID); err != nil {
			return endpoint, modelhosting.ErrRemote
		}
	}
	return endpoint, nil
}

func (p *Provider) waitReady(ctx context.Context, id, healthPath string) (modelhosting.Endpoint, error) {
	last := modelhosting.Endpoint{Provider: p.Name(), Status: modelhosting.Deploying}
	for {
		container, err := p.inspect(ctx, id)
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				last.Status = modelhosting.Failed
				last.Error = "model server did not become ready before the deadline"
				return last, nil
			}
			return modelhosting.Endpoint{}, err
		}
		endpoint := p.endpoint(container)
		last = endpoint
		if endpoint.Status == modelhosting.Failed {
			return endpoint, nil
		}
		if endpoint.Status == modelhosting.ScaledToZero {
			endpoint.Status = modelhosting.Failed
			endpoint.Error = "container stopped before model readiness"
			return endpoint, nil
		}
		if endpoint.Status == modelhosting.Ready && endpoint.URL != "" && p.healthy(ctx, endpoint.URL+healthPath) {
			return endpoint, nil
		}
		timer := time.NewTimer(p.config.PollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			if ctx.Err() == context.Canceled {
				return endpoint, ctx.Err()
			}
			endpoint.Status = modelhosting.Failed
			endpoint.Error = "model server did not become ready before the deadline"
			return endpoint, nil
		case <-timer.C:
		}
	}
}

func (p *Provider) healthy(ctx context.Context, target string) bool {
	if p.config.HealthClient != nil {
		reply, err := p.config.HealthClient.Do(ctx, httpclient.Request{URL: target, Timeout: 3 * time.Second})
		return err == nil && reply.Status >= 200 && reply.Status < 300
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return false
	}
	reply, err := p.health.Do(request)
	if err != nil {
		return false
	}
	defer reply.Body.Close()
	return reply.StatusCode >= 200 && reply.StatusCode < 300
}

func (p *Provider) rename(ctx context.Context, id, name string) error {
	_, err := p.request(ctx, http.MethodPost, "/containers/"+id+"/rename", url.Values{"name": {name}}, nil, nil, 0)
	return err
}

func (p *Provider) replaceName(ctx context.Context, old container, staged, name string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	switchOver, cancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
	defer cancel()
	if old.ID != "" {
		retired := p.prefix + "retired-" + uuid.New()
		if err := p.rename(switchOver, old.ID, retired); err != nil {
			recovery, stop := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer stop()
			if actual, probeErr := p.inspect(recovery, old.ID); probeErr != nil || strings.TrimPrefix(actual.Name, "/") != retired {
				return err
			}
		}
	}
	if err := p.rename(switchOver, staged, name); err != nil {
		rollback, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if actual, probeErr := p.inspect(rollback, staged); probeErr == nil && strings.TrimPrefix(actual.Name, "/") == name {
			return nil
		}
		if old.ID == "" {
			return err
		}
		return errors.Join(err, p.rename(rollback, old.ID, name))
	}
	return nil
}

func (p *Provider) Get(ctx context.Context, id string) (*modelhosting.Endpoint, error) {
	item, err := p.inspect(ctx, id)
	if errors.Is(err, modelhosting.ErrMissing) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	endpoint := p.endpoint(item)
	if strings.TrimPrefix(item.Name, "/") != endpoint.ID {
		return nil, nil
	}
	return &endpoint, nil
}

func (p *Provider) List(ctx context.Context) ([]modelhosting.Endpoint, error) {
	filter, _ := json.Marshal(map[string][]string{"label": {labelScope + "=" + p.config.Scope}})
	var rows []struct{ ID string }
	_, err := p.request(ctx, http.MethodGet, "/containers/json", url.Values{"all": {"true"}, "filters": {string(filter)}}, nil, &rows, 0)
	if err != nil {
		return nil, err
	}
	result := make([]modelhosting.Endpoint, 0, len(rows))
	for _, row := range rows {
		endpoint, err := p.Get(ctx, row.ID)
		if err != nil {
			return nil, err
		}
		if endpoint != nil {
			result = append(result, *endpoint)
		}
	}
	slices.SortFunc(result, func(a, b modelhosting.Endpoint) int { return strings.Compare(a.ID, b.ID) })
	return result, nil
}

func (p *Provider) Scale(ctx context.Context, id string, scaling modelhosting.Scaling) (modelhosting.Endpoint, error) {
	if scaling.MinInstances < 0 || scaling.MinInstances > 1 || scaling.MaxInstances > 1 {
		return modelhosting.Endpoint{}, modelhosting.ErrUnsupported
	}
	p.write.Lock()
	defer p.write.Unlock()
	endpoint, err := p.Get(ctx, id)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	if endpoint == nil {
		return modelhosting.Endpoint{}, modelhosting.ErrMissing
	}
	item, err := p.inspect(ctx, endpoint.ID)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	action := "/start"
	if scaling.MinInstances == 0 {
		action = "/stop"
	}
	if _, err := p.request(ctx, http.MethodPost, "/containers/"+item.ID+action, nil, nil, nil, 0); err != nil {
		return modelhosting.Endpoint{}, err
	}
	result, err := p.inspect(ctx, item.ID)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	return p.endpoint(result), nil
}

func (p *Provider) Remove(ctx context.Context, id string) error {
	p.write.Lock()
	defer p.write.Unlock()
	return p.removeOwned(ctx, id)
}

func (p *Provider) removeOwned(ctx context.Context, id string) error {
	item, err := p.inspect(ctx, id)
	if errors.Is(err, modelhosting.ErrMissing) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = p.request(ctx, http.MethodDelete, "/containers/"+item.ID, url.Values{"force": {"true"}}, nil, nil, 0)
	if errors.Is(err, modelhosting.ErrMissing) {
		return nil
	}
	return err
}

func (*Provider) AuthHeaders(context.Context, string) (http.Header, error) { return http.Header{}, nil }
