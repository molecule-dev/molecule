// Package koyeb deploys model servers as dedicated Koyeb apps and services.
package koyeb

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/modelhosting"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIToken        string `json:"-"`
	APIBaseURL      string
	USRegion        string
	EURegion        string
	CPUInstanceType string
	PollInterval    time.Duration
	Client          httpclient.Client
}

func (Config) String() string       { return "Koyeb configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type Provider struct {
	token, us, eu, cpu string
	wire               vendorwire.Transport
	interval           time.Duration
	mutations          chan struct{}
}

var _ modelhosting.Provider = (*Provider)(nil)

var identifier = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`)
var secretReference = regexp.MustCompile(`^\{\{ secret\.[a-zA-Z0-9_-]+ \}\}$`)

func New(config Config) (*Provider, error) {
	if config.APIToken == "" {
		config.APIToken = os.Getenv("KOYEB_API_TOKEN")
	}
	if strings.TrimSpace(config.APIToken) == "" || strings.ContainsAny(config.APIToken, "\x00\r\n") {
		return nil, modelhosting.ErrNoProvider
	}
	if config.APIBaseURL == "" {
		config.APIBaseURL = "https://app.koyeb.com"
	}
	if config.USRegion == "" {
		config.USRegion = "was"
	}
	if config.EURegion == "" {
		config.EURegion = "fra"
	}
	if config.CPUInstanceType == "" {
		config.CPUInstanceType = "large"
	}
	if !identifier.MatchString(config.USRegion) || !identifier.MatchString(config.EURegion) ||
		!identifier.MatchString(config.CPUInstanceType) || config.PollInterval < 0 {
		return nil, modelhosting.ErrSpec
	}
	if config.PollInterval == 0 {
		config.PollInterval = 5 * time.Second
	}
	wire, err := vendorwire.New(config.APIBaseURL, 10*time.Second, config.Client)
	if err != nil {
		return nil, modelhosting.ErrSpec
	}
	return &Provider{token: config.APIToken, us: config.USRegion, eu: config.EURegion, cpu: config.CPUInstanceType,
		wire: wire, interval: config.PollInterval, mutations: make(chan struct{}, 1)}, nil
}

var accelerators = []modelhosting.Accelerator{
	{Kind: modelhosting.GPU, MinVRAMGB: 24, Model: "gpu-nvidia-l4"},
	{Kind: modelhosting.GPU, MinVRAMGB: 80, Model: "gpu-nvidia-a100"},
	{Kind: modelhosting.GPU, MinVRAMGB: 80, Model: "gpu-nvidia-h100"},
	{Kind: modelhosting.GPU, MinVRAMGB: 141, Model: "gpu-nvidia-h200"},
}

func (*Provider) Name() string { return "koyeb" }

func (*Provider) Capabilities() modelhosting.Capabilities {
	available := []string{"cpu"}
	for _, accelerator := range accelerators {
		available = append(available, accelerator.Model)
	}
	return modelhosting.Capabilities{Accelerators: available, Regions: []string{"us", "eu", "was", "fra", "par", "sin", "tyo", "aws-us-east-1"},
		ScaleToZero: true, IdleTimeoutRange: [2]int{300, 43200}, ColdStartHint: "deep sleep typically wakes in 1 to 5 seconds, plus model load"}
}

func (*Provider) AuthHeaders(ctx context.Context, _ string) (http.Header, error) {
	return make(http.Header), ctx.Err()
}

type app struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Domains []struct {
		Name string `json:"name"`
	} `json:"domains"`
}

type service struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	App        string `json:"app_id"`
	Deployment string `json:"latest_deployment_id"`
	Status     string `json:"status"`
	Created    string `json:"created_at"`
}

type appEnvelope struct {
	App  *app  `json:"app"`
	Apps []app `json:"apps"`
}

type serviceEnvelope struct {
	Service  *service  `json:"service"`
	Services []service `json:"services"`
	HasNext  bool      `json:"has_next"`
}

type definition = map[string]json.RawMessage

func encodeDefinition(value map[string]any) (definition, error) {
	result := make(definition, len(value))
	for key, field := range value {
		data, err := json.Marshal(field)
		if err != nil {
			return nil, modelhosting.ErrSpec
		}
		result[key] = data
	}
	return result, nil
}

func scalingDefinition(scaling modelhosting.Scaling) []map[string]any {
	var targets []map[string]any
	if scaling.MinInstances == 0 {
		targets = append(targets, map[string]any{"sleep_idle_delay": map[string]int{"value": scaling.IdleTimeoutSeconds}})
	}
	if scaling.Concurrency != 0 {
		targets = append(targets, map[string]any{"concurrent_requests": map[string]int{"value": scaling.Concurrency}})
	}
	definition := map[string]any{"min": scaling.MinInstances, "max": scaling.MaxInstances}
	if len(targets) != 0 {
		definition["targets"] = targets
	}
	return []map[string]any{definition}
}

func (p *Provider) definition(spec modelhosting.Spec, region string) (definition, error) {
	compute := p.cpu
	if spec.Accelerator.Kind == modelhosting.GPU {
		index := slices.IndexFunc(accelerators, func(acc modelhosting.Accelerator) bool {
			return acc.MinVRAMGB >= spec.Accelerator.MinVRAMGB && (spec.Accelerator.Model == "" || acc.Model == spec.Accelerator.Model)
		})
		if index == -1 {
			return nil, modelhosting.ErrUnsupported
		}
		compute = accelerators[index].Model
	}
	container := map[string]any{"image": spec.Image}
	if len(spec.Command) != 0 {
		container["entrypoint"], container["args"] = spec.Command[:1], spec.Command[1:]
	}
	values := make(map[string]string, len(spec.Env)+len(spec.SecretEnv))
	maps.Copy(values, spec.Env)
	for key, value := range spec.SecretEnv {
		if !secretReference.MatchString(value) {
			return nil, modelhosting.ErrSpec
		}
		values[key] = value
	}
	environment := make([]map[string]string, 0, len(values))
	for _, key := range slices.Sorted(maps.Keys(values)) {
		environment = append(environment, map[string]string{"key": key, "value": values[key]})
	}
	return encodeDefinition(map[string]any{"type": "WEB", "name": spec.Name, "docker": container, "env": environment,
		"ports": []map[string]any{{"port": spec.Port, "protocol": "http"}}, "routes": []map[string]any{{"port": spec.Port, "path": "/"}},
		"regions": []string{region}, "instance_types": []map[string]string{{"type": compute}}, "scalings": scalingDefinition(spec.Scaling),
		"health_checks": []map[string]any{{"grace_period": 300, "http": map[string]any{"port": spec.Port, "path": spec.HealthPath}}}})
}

func call[T any](ctx context.Context, p *Provider, method, path string, query url.Values, body any) (T, error) {
	var output T
	header := http.Header{"Authorization": {"Bearer " + p.token}, "Accept": {"application/json"}}
	if body != nil {
		header.Set("Content-Type", "application/json")
	}
	response, err := p.wire.Do(ctx, httpclient.Request{Method: method, URL: "/v1" + path, Query: query, Header: header, Body: body})
	if response.Status == http.StatusNotFound {
		return output, nil
	}
	if err != nil {
		if ctx.Err() != nil {
			return output, ctx.Err()
		}
		return output, &vendorwire.Failure{Status: response.Status, Cause: modelhosting.ErrRemote}
	}
	if len(response.Body) != 0 && json.Unmarshal(response.Body, &output) != nil {
		return output, modelhosting.ErrRemote
	}
	return output, nil
}

func (p *Provider) getService(ctx context.Context, id string) (*service, error) {
	if !identifier.MatchString(id) {
		return nil, modelhosting.ErrSpec
	}
	result, err := call[serviceEnvelope](ctx, p, http.MethodGet, "/services/"+id, nil, nil)
	return result.Service, err
}

func (p *Provider) getApp(ctx context.Context, id string) (*app, error) {
	if !identifier.MatchString(id) {
		return nil, modelhosting.ErrRemote
	}
	result, err := call[appEnvelope](ctx, p, http.MethodGet, "/apps/"+id, nil, nil)
	return result.App, err
}

func (p *Provider) getDefinition(ctx context.Context, deployment string) (definition, error) {
	if deployment == "" {
		return nil, nil
	}
	if !identifier.MatchString(deployment) {
		return nil, modelhosting.ErrRemote
	}
	result, err := call[struct {
		Deployment struct {
			Definition definition `json:"definition"`
		} `json:"deployment"`
	}](ctx, p, http.MethodGet, "/deployments/"+deployment, nil, nil)
	return result.Deployment.Definition, err
}

func status(value string) modelhosting.Status {
	switch value {
	case "HEALTHY":
		return modelhosting.Ready
	case "PAUSED":
		return modelhosting.ScaledToZero
	case "UNHEALTHY":
		return modelhosting.Failed
	case "DELETING", "DELETED":
		return modelhosting.Removed
	default:
		return modelhosting.Deploying
	}
}

func observed(fields definition) (modelhosting.Accelerator, modelhosting.Scaling, string, error) {
	acc := modelhosting.Accelerator{Kind: modelhosting.CPU}
	scaling := modelhosting.Scaling{MaxInstances: 1, IdleTimeoutSeconds: 300}
	var regions []string
	var sizes []struct {
		Type string `json:"type"`
	}
	var scales []struct {
		Min     int `json:"min"`
		Max     int `json:"max"`
		Targets []struct {
			Sleep *struct{ Value int } `json:"sleep_idle_delay"`
			Limit *struct{ Value int } `json:"concurrent_requests"`
		} `json:"targets"`
	}
	if raw := fields["regions"]; len(raw) != 0 && json.Unmarshal(raw, &regions) != nil {
		return acc, scaling, "", modelhosting.ErrRemote
	}
	if raw := fields["instance_types"]; len(raw) != 0 && json.Unmarshal(raw, &sizes) != nil {
		return acc, scaling, "", modelhosting.ErrRemote
	}
	if raw := fields["scalings"]; len(raw) != 0 && json.Unmarshal(raw, &scales) != nil {
		return acc, scaling, "", modelhosting.ErrRemote
	}
	region := ""
	if len(regions) != 0 {
		region = regions[0]
	}
	if len(sizes) != 0 {
		for _, candidate := range accelerators {
			if sizes[0].Type == candidate.Model {
				acc = candidate
				break
			}
		}
	}
	if len(scales) != 0 {
		scaling.MinInstances, scaling.MaxInstances = scales[0].Min, scales[0].Max
		for _, target := range scales[0].Targets {
			if target.Sleep != nil {
				scaling.IdleTimeoutSeconds = target.Sleep.Value
			}
			if target.Limit != nil {
				scaling.Concurrency = target.Limit.Value
			}
		}
	}
	return acc, scaling, region, nil
}

func (p *Provider) view(item service, parent *app, acc modelhosting.Accelerator, scaling modelhosting.Scaling, region string) (modelhosting.Endpoint, error) {
	if !identifier.MatchString(item.ID) {
		return modelhosting.Endpoint{}, modelhosting.ErrRemote
	}
	output := modelhosting.Endpoint{ID: item.ID, Provider: p.Name(), Name: item.Name, Status: status(item.Status),
		Accelerator: acc, Scaling: scaling, Region: region, CreatedAt: item.Created}
	if output.Status == modelhosting.Failed {
		output.Error = "Koyeb reported an unhealthy service"
	}
	if parent != nil {
		for _, entry := range parent.Domains {
			target, err := url.Parse("https://" + entry.Name)
			if err == nil && target.Hostname() != "" && target.User == nil && target.Port() == "" && target.Path == "" &&
				target.RawQuery == "" && target.Fragment == "" && !target.ForceQuery {
				output.URL = target.String()
				break
			}
		}
	}
	return output, nil
}

func (p *Provider) inspect(ctx context.Context, item service, parent *app) (modelhosting.Endpoint, error) {
	fields, err := p.getDefinition(ctx, item.Deployment)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	acc, scaling, region, err := observed(fields)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	return p.view(item, parent, acc, scaling, region)
}

func (p *Provider) Get(ctx context.Context, id string) (*modelhosting.Endpoint, error) {
	item, err := p.getService(ctx, id)
	if item == nil || err != nil {
		return nil, err
	}
	parent, err := p.getApp(ctx, item.App)
	if err != nil {
		return nil, err
	}
	output, err := p.inspect(ctx, *item, parent)
	if err != nil {
		return nil, err
	}
	return &output, nil
}

func (p *Provider) List(ctx context.Context) ([]modelhosting.Endpoint, error) {
	result := []modelhosting.Endpoint{}
	apps := make(map[string]*app)
	for offset := 0; ; offset += 100 {
		page, err := call[serviceEnvelope](ctx, p, http.MethodGet, "/services", url.Values{"limit": {"100"}, "offset": {strconv.Itoa(offset)}}, nil)
		if err != nil {
			return nil, err
		}
		for _, item := range page.Services {
			parent, cached := apps[item.App]
			if !cached {
				parent, err = p.getApp(ctx, item.App)
				if err != nil {
					return nil, err
				}
				apps[item.App] = parent
			}
			if parent != nil && parent.Name == item.Name {
				output, err := p.inspect(ctx, item, parent)
				if err != nil {
					return nil, err
				}
				result = append(result, output)
			}
		}
		if !page.HasNext {
			return result, nil
		}
		if len(page.Services) == 0 {
			return nil, modelhosting.ErrRemote
		}
	}
}

func (p *Provider) update(ctx context.Context, id string, fields definition) (*service, error) {
	if !identifier.MatchString(id) {
		return nil, modelhosting.ErrRemote
	}
	output, err := call[serviceEnvelope](ctx, p, http.MethodPut, "/services/"+id, nil, map[string]any{"definition": fields})
	if output.Service == nil && err == nil {
		err = modelhosting.ErrMissing
	}
	return output.Service, err
}

func (p *Provider) Scale(ctx context.Context, id string, scaling modelhosting.Scaling) (modelhosting.Endpoint, error) {
	if err := modelhosting.ValidateScaling(scaling, p.Capabilities()); err != nil {
		return modelhosting.Endpoint{}, err
	}
	item, err := p.getService(ctx, id)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	if item == nil {
		return modelhosting.Endpoint{}, modelhosting.ErrMissing
	}
	fields, err := p.getDefinition(ctx, item.Deployment)
	if err != nil || fields == nil {
		if err == nil {
			err = modelhosting.ErrMissing
		}
		return modelhosting.Endpoint{}, err
	}
	fields["scalings"], err = json.Marshal(scalingDefinition(scaling))
	if err != nil {
		return modelhosting.Endpoint{}, modelhosting.ErrSpec
	}
	updated, err := p.update(ctx, id, fields)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	parent, err := p.getApp(ctx, item.App)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	acc, _, region, err := observed(fields)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	return p.view(*updated, parent, acc, scaling, region)
}

func (p *Provider) lock(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case p.mutations <- struct{}{}:
		return nil
	}
}

func (p *Provider) Remove(ctx context.Context, id string) error {
	if err := p.lock(ctx); err != nil {
		return err
	}
	defer func() { <-p.mutations }()
	item, err := p.getService(ctx, id)
	if item == nil || err != nil {
		return err
	}
	parent, err := p.getApp(ctx, item.App)
	if err != nil {
		return err
	}
	if parent == nil || parent.ID != item.App || parent.Name != item.Name {
		return modelhosting.ErrUnsupported
	}
	entries, err := call[serviceEnvelope](ctx, p, http.MethodGet, "/services", url.Values{"app_id": {item.App}, "limit": {"100"}}, nil)
	if err != nil {
		return err
	}
	if entries.HasNext || len(entries.Services) != 1 || entries.Services[0].ID != id {
		return modelhosting.ErrUnsupported
	}
	_, err = call[struct{}](ctx, p, http.MethodDelete, "/apps/"+item.App, nil, nil)
	return err
}

func (p *Provider) provision(ctx context.Context, name string, fields definition) (*service, error) {
	if err := p.lock(ctx); err != nil {
		return nil, err
	}
	defer func() { <-p.mutations }()
	apps, err := call[appEnvelope](ctx, p, http.MethodGet, "/apps", url.Values{"name": {name}}, nil)
	if err != nil {
		return nil, err
	}
	parent := ""
	for _, entry := range apps.Apps {
		if entry.Name == name {
			parent = entry.ID
			break
		}
	}
	if parent == "" {
		created, err := call[appEnvelope](ctx, p, http.MethodPost, "/apps", nil, map[string]string{"name": name})
		if err != nil {
			return nil, err
		}
		if created.App == nil {
			return nil, modelhosting.ErrRemote
		}
		parent = created.App.ID
	}
	if !identifier.MatchString(parent) {
		return nil, modelhosting.ErrRemote
	}
	entries, err := call[serviceEnvelope](ctx, p, http.MethodGet, "/services", url.Values{"app_id": {parent}, "name": {name}}, nil)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries.Services {
		if entry.Name == name && entry.App == parent {
			return p.update(ctx, entry.ID, fields)
		}
	}
	created, err := call[serviceEnvelope](ctx, p, http.MethodPost, "/services", nil, map[string]any{"app_id": parent, "definition": fields})
	if created.Service == nil && err == nil {
		err = modelhosting.ErrRemote
	}
	return created.Service, err
}

func (p *Provider) Deploy(ctx context.Context, spec modelhosting.Spec, options modelhosting.DeployOptions) (modelhosting.Endpoint, error) {
	if err := modelhosting.AssertDeployable(spec, p.Capabilities()); err != nil {
		return modelhosting.Endpoint{}, err
	}
	region := spec.Region
	switch region {
	case "us":
		region = p.us
	case "eu":
		region = p.eu
	}
	if !identifier.MatchString(region) || options.Timeout < 0 {
		return modelhosting.Endpoint{}, modelhosting.ErrSpec
	}
	fields, err := p.definition(spec, region)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	item, err := p.provision(ctx, spec.Name, fields)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	if options.Timeout == 0 {
		options.Timeout = 15 * time.Minute
	}
	if options.Progress != nil {
		options.Progress("koyeb: waiting for the service rollout")
	}
	checking, cancel := context.WithTimeout(ctx, options.Timeout)
	defer cancel()
	for checking.Err() == nil {
		latest, err := p.getService(checking, item.ID)
		if err != nil && checking.Err() == nil {
			return modelhosting.Endpoint{}, err
		}
		if latest != nil {
			item = latest
		}
		if state := status(item.Status); state == modelhosting.Ready || state == modelhosting.Failed {
			break
		}
		timer := time.NewTimer(p.interval)
		select {
		case <-timer.C:
		case <-checking.Done():
			timer.Stop()
		}
	}
	if err := ctx.Err(); err != nil {
		return modelhosting.Endpoint{}, err
	}
	parent, err := p.getApp(ctx, item.App)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	output, err := p.view(*item, parent, spec.Accelerator, spec.Scaling, region)
	if err == nil && output.Status == modelhosting.Deploying {
		output.Status, output.Error = modelhosting.Failed, "service did not become healthy before the timeout"
	}
	return output, err
}
