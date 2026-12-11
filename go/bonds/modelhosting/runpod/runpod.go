// Package runpod hosts GPU-backed HTTP model endpoints on RunPod Serverless.
package runpod

import (
	"context"
	"encoding/json"
	"fmt"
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

const (
	defaultREST     = "https://rest.runpod.io/v1"
	defaultGraphQL  = "https://api.runpod.io/graphql"
	defaultEndpoint = "https://{id}.api.runpod.ai"
)

type Config struct {
	APIKey           string `json:"-"`
	RESTBaseURL      string
	GraphQLURL       string
	EndpointTemplate string
	USLocations      string
	EULocations      string
	ContainerDiskGB  int
	PollInterval     time.Duration
	Client           httpclient.Client
}

func (Config) String() string       { return "RunPod configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type Provider struct {
	key, endpoint, us, eu string
	rest                  vendorwire.Transport
	graph                 vendorwire.Endpoint
	client                httpclient.Client
	disk                  int
	interval              time.Duration
	mutations             chan struct{}
}

var _ modelhosting.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("RUNPOD_API_KEY")
	}
	if strings.TrimSpace(config.APIKey) == "" || strings.ContainsAny(config.APIKey, "\r\n\x00") {
		return nil, modelhosting.ErrNoProvider
	}
	if config.RESTBaseURL == "" {
		config.RESTBaseURL = defaultREST
	}
	if config.GraphQLURL == "" {
		config.GraphQLURL = defaultGraphQL
	}
	if config.EndpointTemplate == "" {
		config.EndpointTemplate = defaultEndpoint
	}
	if strings.Count(config.EndpointTemplate, "{id}") != 1 || strings.ContainsAny(config.EndpointTemplate, "?#") {
		return nil, modelhosting.ErrSpec
	}
	if _, err := vendorwire.New(strings.Replace(config.EndpointTemplate, "{id}", "go-validate", 1), 0, config.Client); err != nil {
		return nil, modelhosting.ErrSpec
	}
	if config.USLocations == "" {
		config.USLocations = "US"
	}
	if config.EULocations == "" {
		config.EULocations = "CZ,FR,GB,NO,RO"
	}
	if !validLocations(config.USLocations) || !validLocations(config.EULocations) || config.ContainerDiskGB < 0 || config.PollInterval < 0 {
		return nil, modelhosting.ErrSpec
	}
	if config.ContainerDiskGB == 0 {
		config.ContainerDiskGB = 20
	}
	if config.PollInterval == 0 {
		config.PollInterval = 5 * time.Second
	}
	rest, err := vendorwire.New(config.RESTBaseURL, 10*time.Second, config.Client)
	if err != nil {
		return nil, modelhosting.ErrSpec
	}
	graph, err := vendorwire.NewEndpoint(config.GraphQLURL, 10*time.Second, config.Client)
	if err != nil {
		return nil, modelhosting.ErrSpec
	}
	return &Provider{key: config.APIKey, endpoint: config.EndpointTemplate, us: config.USLocations, eu: config.EULocations,
		rest: rest, graph: graph, client: config.Client, disk: config.ContainerDiskGB, interval: config.PollInterval,
		mutations: make(chan struct{}, 1)}, nil
}

type gpuPool struct {
	name string
	vram float64
}

var gpuPools = []gpuPool{{"AMPERE_16", 16}, {"AMPERE_24", 24}, {"ADA_24", 24}, {"AMPERE_48", 48},
	{"ADA_48_PRO", 48}, {"AMPERE_80", 80}, {"ADA_80_PRO", 80}}

func (*Provider) Name() string { return "runpod" }

func (*Provider) Capabilities() modelhosting.Capabilities {
	accelerators := make([]string, 0, len(gpuPools))
	for _, pool := range gpuPools {
		accelerators = append(accelerators, pool.name)
	}
	return modelhosting.Capabilities{Accelerators: accelerators, Regions: []string{"us", "eu", "US", "CZ", "FR", "GB", "NO", "RO"},
		ScaleToZero: true, IdleTimeoutRange: [2]int{1, 3600}, PlatformAuth: true,
		ColdStartHint: `FlashBoot reduces cold starts. Retry "no workers available" 3 times, 5–10 seconds apart.`}
}

var safeID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`)
var locations = regexp.MustCompile(`^[A-Z]{2}(,[A-Z]{2})*$`)

func validLocations(value string) bool { return locations.MatchString(value) }

func gpuIDsFor(acc modelhosting.Accelerator) (string, error) {
	var fit []string
	var minimum float64
	for _, pool := range gpuPools {
		if acc.MinVRAMGB > pool.vram || acc.Model != "" && acc.Model != pool.name || minimum != 0 && pool.vram != minimum {
			continue
		}
		fit = append(fit, pool.name)
		minimum = pool.vram
	}
	if len(fit) == 0 || acc.Kind != modelhosting.GPU {
		return "", modelhosting.ErrUnsupported
	}
	return strings.Join(fit, ","), nil
}

func (p *Provider) AuthHeaders(ctx context.Context, _ string) (http.Header, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return http.Header{"Authorization": {"Bearer " + p.key}}, nil
}

type externalEndpoint struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	TemplateID  string            `json:"templateId"`
	Min         *int              `json:"workersMin"`
	Max         *int              `json:"workersMax"`
	Idle        *int              `json:"idleTimeout"`
	Concurrency int               `json:"scalerValue"`
	GPUTypeIDs  []string          `json:"gpuTypeIds"`
	DataCenters []string          `json:"dataCenterIds"`
	CreatedAt   string            `json:"createdAt"`
	Workers     []json.RawMessage `json:"workers"`
}

type template struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (p *Provider) urlFor(id string) string { return strings.Replace(p.endpoint, "{id}", id, 1) }

func (p *Provider) view(raw externalEndpoint) (modelhosting.Endpoint, error) {
	if !safeID.MatchString(raw.ID) {
		return modelhosting.Endpoint{}, modelhosting.ErrRemote
	}
	status := modelhosting.Ready
	if raw.Workers != nil && len(raw.Workers) == 0 {
		status = modelhosting.ScaledToZero
	}
	accelerator := modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 16}
	for _, pool := range gpuPools {
		if slices.Contains(raw.GPUTypeIDs, pool.name) {
			accelerator.MinVRAMGB, accelerator.Model = pool.vram, pool.name
			break
		}
	}
	return modelhosting.Endpoint{ID: raw.ID, Name: raw.Name, Provider: p.Name(), URL: p.urlFor(raw.ID),
		Status: status, Accelerator: accelerator, Region: strings.Join(raw.DataCenters, ","), CreatedAt: raw.CreatedAt,
		Scaling: modelhosting.Scaling{MinInstances: value(raw.Min, 0), MaxInstances: value(raw.Max, 1),
			IdleTimeoutSeconds: value(raw.Idle, 5), Concurrency: raw.Concurrency}}, nil
}

func value(number *int, fallback int) int {
	if number == nil {
		return fallback
	}
	return *number
}

func request[T any](ctx context.Context, p *Provider, method, path string, query url.Values, body any) (T, bool, error) {
	var result T
	headers, err := p.AuthHeaders(ctx, "")
	if err != nil {
		return result, false, err
	}
	headers.Set("Accept", "application/json")
	if body != nil {
		headers.Set("Content-Type", "application/json")
	}
	response, err := p.rest.Do(ctx, httpclient.Request{Method: method, URL: path, Query: query, Header: headers, Body: body})
	if response.Status == http.StatusNotFound {
		return result, false, nil
	}
	if err != nil {
		if ctx.Err() != nil {
			return result, false, ctx.Err()
		}
		return result, false, &vendorwire.Failure{Status: response.Status, Cause: modelhosting.ErrRemote}
	}
	if response.Status != http.StatusNoContent && len(response.Body) != 0 && json.Unmarshal(response.Body, &result) != nil {
		return result, false, modelhosting.ErrRemote
	}
	return result, true, nil
}

func (p *Provider) raw(ctx context.Context, id string) (externalEndpoint, bool, error) {
	if !safeID.MatchString(id) {
		return externalEndpoint{}, false, modelhosting.ErrSpec
	}
	return request[externalEndpoint](ctx, p, http.MethodGet, "/endpoints/"+id, url.Values{"includeWorkers": {"true"}}, nil)
}

func (p *Provider) Get(ctx context.Context, id string) (*modelhosting.Endpoint, error) {
	data, found, err := p.raw(ctx, id)
	if !found || err != nil {
		return nil, err
	}
	view, err := p.view(data)
	if err != nil {
		return nil, err
	}
	return &view, nil
}

func (p *Provider) List(ctx context.Context) ([]modelhosting.Endpoint, error) {
	data, _, err := request[[]externalEndpoint](ctx, p, http.MethodGet, "/endpoints", nil, nil)
	if err != nil {
		return nil, err
	}
	endpoints := make([]modelhosting.Endpoint, 0, len(data))
	for _, entry := range data {
		endpoint, err := p.view(entry)
		if err != nil {
			return nil, err
		}
		endpoints = append(endpoints, endpoint)
	}
	return endpoints, nil
}

type scalingPatch struct {
	Minimum     int    `json:"workersMin"`
	Maximum     int    `json:"workersMax"`
	Idle        int    `json:"idleTimeout,omitempty"`
	Concurrency int    `json:"scalerValue,omitempty"`
	Scaler      string `json:"scalerType,omitempty"`
	TemplateID  string `json:"templateId,omitempty"`
}

func (p *Provider) Scale(ctx context.Context, id string, scaling modelhosting.Scaling) (modelhosting.Endpoint, error) {
	if !safeID.MatchString(id) {
		return modelhosting.Endpoint{}, modelhosting.ErrSpec
	}
	scaling.IdleTimeoutSeconds = min(3600, max(1, scaling.IdleTimeoutSeconds))
	if err := modelhosting.ValidateScaling(scaling, p.Capabilities()); err != nil {
		return modelhosting.Endpoint{}, err
	}
	patch := scalingPatch{Minimum: scaling.MinInstances, Maximum: scaling.MaxInstances, Idle: scaling.IdleTimeoutSeconds,
		Concurrency: scaling.Concurrency}
	entry, found, err := request[externalEndpoint](ctx, p, http.MethodPatch, "/endpoints/"+id, nil, patch)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	if !found {
		return modelhosting.Endpoint{}, modelhosting.ErrMissing
	}
	return p.view(entry)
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
	entry, found, err := p.raw(ctx, id)
	if err != nil || !found {
		return err
	}
	if _, _, err := request[externalEndpoint](ctx, p, http.MethodPatch, "/endpoints/"+id, nil, scalingPatch{}); err != nil {
		return err
	}
	if _, _, err := request[struct{}](ctx, p, http.MethodDelete, "/endpoints/"+id, nil, nil); err != nil {
		return err
	}
	if !safeID.MatchString(entry.TemplateID) || entry.Name == "" {
		return nil
	}
	others, _, err := request[[]externalEndpoint](ctx, p, http.MethodGet, "/endpoints", nil, nil)
	if err != nil {
		return err
	}
	if slices.ContainsFunc(others, func(other externalEndpoint) bool { return other.TemplateID == entry.TemplateID }) {
		return nil
	}
	owned, found, err := request[template](ctx, p, http.MethodGet, "/templates/"+entry.TemplateID, nil, nil)
	if err != nil || !found || owned.Name != entry.Name+"-template" || owned.ID != entry.TemplateID {
		return err
	}
	_, _, err = request[struct{}](ctx, p, http.MethodDelete, "/templates/"+entry.TemplateID, nil, nil)
	return err
}

func (p *Provider) Deploy(ctx context.Context, spec modelhosting.Spec, options modelhosting.DeployOptions) (modelhosting.Endpoint, error) {
	if err := modelhosting.AssertDeployable(spec, p.Capabilities()); err != nil {
		return modelhosting.Endpoint{}, err
	}
	gpu, err := gpuIDsFor(spec.Accelerator)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	region := spec.Region
	switch region {
	case "us":
		region = p.us
	case "eu":
		region = p.eu
	}
	if !validLocations(region) || options.Timeout < 0 {
		return modelhosting.Endpoint{}, modelhosting.ErrSpec
	}
	if options.Timeout == 0 {
		options.Timeout = 20 * time.Minute
	}
	id, err := p.provision(ctx, spec, gpu, region)
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	endpoint, err := p.view(externalEndpoint{ID: id, Name: spec.Name})
	if err != nil {
		return modelhosting.Endpoint{}, err
	}
	endpoint.Region, endpoint.Accelerator, endpoint.Scaling = spec.Region, spec.Accelerator, spec.Scaling
	if options.Progress != nil {
		options.Progress("runpod: waiting for the endpoint")
	}
	ctxHealth, cancel := context.WithTimeout(ctx, options.Timeout)
	defer cancel()
	if err := p.waitHealthy(ctxHealth, endpoint.URL, spec.HealthPath); err != nil {
		if ctx.Err() != nil {
			return endpoint, ctx.Err()
		}
		endpoint.Status, endpoint.Error = modelhosting.Failed, "endpoint did not become healthy before the timeout"
	} else if options.Progress != nil {
		options.Progress("runpod: ready")
	}
	return endpoint, nil
}

func (p *Provider) provision(ctx context.Context, spec modelhosting.Spec, gpu, region string) (string, error) {
	if err := p.lock(ctx); err != nil {
		return "", err
	}
	defer func() { <-p.mutations }()
	templateID, err := p.ensureTemplate(ctx, spec)
	if err != nil {
		return "", err
	}
	endpoints, _, err := request[[]externalEndpoint](ctx, p, http.MethodGet, "/endpoints", nil, nil)
	if err != nil {
		return "", err
	}
	scaling := scalingPatch{TemplateID: templateID, Minimum: spec.Scaling.MinInstances, Maximum: spec.Scaling.MaxInstances,
		Idle: spec.Scaling.IdleTimeoutSeconds, Concurrency: max(1, spec.Scaling.Concurrency), Scaler: "REQUEST_COUNT"}
	for _, entry := range endpoints {
		if entry.Name == spec.Name {
			if !safeID.MatchString(entry.ID) {
				return "", modelhosting.ErrRemote
			}
			_, found, err := request[externalEndpoint](ctx, p, http.MethodPatch, "/endpoints/"+entry.ID, nil, scaling)
			if !found && err == nil {
				err = modelhosting.ErrMissing
			}
			return entry.ID, err
		}
	}
	return p.create(ctx, spec.Name, gpu, region, scaling)
}

func (p *Provider) ensureTemplate(ctx context.Context, spec modelhosting.Spec) (string, error) {
	env := make(map[string]string, len(spec.Env)+len(spec.SecretEnv)+3)
	for key, value := range spec.Env {
		env[key] = value
	}
	for key, value := range spec.SecretEnv {
		env[key] = value
	}
	port := strconv.Itoa(spec.Port)
	env["PORT"], env["PORT_HEALTH"], env["HEALTH_CHECK_PATH"] = port, port, spec.HealthPath
	name := spec.Name + "-template"
	input := map[string]any{"name": name, "imageName": spec.Image, "isServerless": true, "containerDiskInGb": p.disk,
		"ports": []string{port + "/http"}, "env": env}
	if len(spec.Command) != 0 {
		input["dockerStartCmd"] = spec.Command
	}
	templates, _, err := request[[]template](ctx, p, http.MethodGet, "/templates", nil, nil)
	if err != nil {
		return "", err
	}
	for _, existing := range templates {
		if existing.Name == name {
			if !safeID.MatchString(existing.ID) {
				return "", modelhosting.ErrRemote
			}
			_, found, err := request[template](ctx, p, http.MethodPatch, "/templates/"+existing.ID, nil, input)
			if !found && err == nil {
				err = modelhosting.ErrMissing
			}
			return existing.ID, err
		}
	}
	data, _, err := request[template](ctx, p, http.MethodPost, "/templates", nil, input)
	if err == nil && !safeID.MatchString(data.ID) {
		err = modelhosting.ErrRemote
	}
	return data.ID, err
}

func (p *Provider) create(ctx context.Context, name, gpu, region string, scaling scalingPatch) (string, error) {
	const mutation = `mutation { saveEndpoint(input: {name: %q, templateId: %q, gpuIds: %q, locations: %q,
		workersMin: %d, workersMax: %d, idleTimeout: %d, scalerType: %q, scalerValue: %d,
		flashBootType: "FLASHBOOT", type: "LB"}) { id name } }`
	query := fmt.Sprintf(mutation, name, scaling.TemplateID, gpu, region, scaling.Minimum, scaling.Maximum,
		scaling.Idle, scaling.Scaler, scaling.Concurrency)
	header, err := p.AuthHeaders(ctx, "")
	if err != nil {
		return "", err
	}
	header.Set("Content-Type", "application/json")
	response, err := p.graph.Do(ctx, httpclient.Request{Method: http.MethodPost, Header: header, Body: map[string]string{"query": query}})
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", &vendorwire.Failure{Status: response.Status, Cause: modelhosting.ErrRemote}
	}
	var data struct {
		Errors []json.RawMessage `json:"errors"`
		Data   struct {
			Endpoint externalEndpoint `json:"saveEndpoint"`
		} `json:"data"`
	}
	if json.Unmarshal(response.Body, &data) != nil || len(data.Errors) != 0 || !safeID.MatchString(data.Data.Endpoint.ID) {
		return "", modelhosting.ErrRemote
	}
	return data.Data.Endpoint.ID, nil
}

func (p *Provider) waitHealthy(ctx context.Context, endpoint, health string) error {
	target, err := vendorwire.NewEndpoint(strings.TrimRight(endpoint, "/")+health, 10*time.Second, p.client)
	if err != nil {
		return modelhosting.ErrSpec
	}
	for ctx.Err() == nil {
		header, err := p.AuthHeaders(ctx, "")
		if err != nil {
			return err
		}
		if _, err := target.Do(ctx, httpclient.Request{Method: http.MethodGet, Header: header}); err == nil {
			return nil
		}
		timer := time.NewTimer(p.interval)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		}
	}
	return ctx.Err()
}
