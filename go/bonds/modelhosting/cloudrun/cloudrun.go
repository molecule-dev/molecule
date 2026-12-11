// Package cloudrun deploys model endpoints using the Cloud Run v2 Admin API.
package cloudrun

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/modelhosting"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	Project               string
	ServiceAccountJSON    string `json:"-"`
	USRegion              string
	EURegion              string
	RuntimeServiceAccount string
	APIBaseURL            string
	TokenURL              string
	PollInterval          time.Duration
	Client                httpclient.Client
}

func (Config) String() string       { return "Cloud Run configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type Provider struct {
	project, us, eu, account string
	interval                 time.Duration
	wire                     vendorwire.Transport
	tokens                   *tokenSource
}

var _ modelhosting.Provider = (*Provider)(nil)
var projectID = regexp.MustCompile(`^(?:[a-z][a-z0-9-]{3,61}[a-z0-9]|[0-9]{6,20})$`)
var regionID = regexp.MustCompile(`^[a-z][a-z0-9-]{2,28}[0-9]$`)

func New(cfg Config) (*Provider, error) {
	if cfg.Project == "" {
		cfg.Project = os.Getenv("GOOGLE_CLOUD_PROJECT")
	}
	if cfg.ServiceAccountJSON == "" {
		cfg.ServiceAccountJSON = os.Getenv("GOOGLE_SERVICE_ACCOUNT_JSON")
	}
	if cfg.Project == "" || cfg.ServiceAccountJSON == "" {
		return nil, modelhosting.ErrNoProvider
	}
	if cfg.USRegion == "" {
		cfg.USRegion = "us-central1"
	}
	if cfg.EURegion == "" {
		cfg.EURegion = "europe-west4"
	}
	if cfg.APIBaseURL == "" {
		cfg.APIBaseURL = "https://run.googleapis.com"
	}
	if cfg.TokenURL == "" {
		cfg.TokenURL = "https://oauth2.googleapis.com/token"
	}
	if cfg.PollInterval == 0 {
		cfg.PollInterval = 5 * time.Second
	}
	if !projectID.MatchString(cfg.Project) || !regionID.MatchString(cfg.USRegion) || !regionID.MatchString(cfg.EURegion) ||
		cfg.PollInterval < 0 || strings.ContainsAny(cfg.RuntimeServiceAccount, "\r\n\x00") {
		return nil, modelhosting.ErrSpec
	}
	wire, err := vendorwire.New(cfg.APIBaseURL, 10*time.Second, cfg.Client)
	if err != nil {
		return nil, modelhosting.ErrSpec
	}
	tokens, err := newTokens(cfg.ServiceAccountJSON, cfg.TokenURL, cfg.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{project: cfg.Project, us: cfg.USRegion, eu: cfg.EURegion, account: cfg.RuntimeServiceAccount,
		interval: cfg.PollInterval, wire: wire, tokens: tokens}, nil
}

func (*Provider) Name() string { return "cloud-run" }

func (*Provider) Capabilities() modelhosting.Capabilities {
	return modelhosting.Capabilities{Accelerators: []string{"cpu", "nvidia-l4"}, Regions: append([]string{"us", "eu"}, gpuRegions...),
		ScaleToZero: true, IdleTimeoutRange: [2]int{0, 86400}, PlatformAuth: true,
		ColdStartHint: "L4 instances typically start in approximately five seconds, plus model load"}
}

func (p *Provider) region(name string) string {
	switch name {
	case "us":
		return p.us
	case "eu":
		return p.eu
	default:
		return name
	}
}

func (p *Provider) parent(region string) string {
	return "projects/" + p.project + "/locations/" + region
}

func (p *Provider) validID(id string) bool {
	parts := strings.Split(id, "/")
	return len(parts) == 6 && parts[0] == "projects" && parts[1] == p.project && parts[2] == "locations" &&
		regionID.MatchString(parts[3]) && parts[4] == "services" && modelhosting.ValidEndpointName(parts[5])
}

func (p *Provider) request(ctx context.Context, method, path string, query url.Values, input, output any) error {
	token, err := p.tokens.get(ctx, "")
	if err != nil {
		return err
	}
	header := http.Header{"Authorization": {"Bearer " + token}, "Accept": {"application/json"}}
	var body []byte
	if input != nil {
		body, err = json.Marshal(input)
		if err != nil {
			return modelhosting.ErrSpec
		}
		header.Set("Content-Type", "application/json")
	}
	response, err := p.wire.Do(ctx, httpclient.Request{Method: method, URL: "/v2/" + path, Query: query, Header: header, Body: body})
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if response.Status == http.StatusNotFound {
			return modelhosting.ErrMissing
		}
		return &vendorwire.Failure{Status: response.Status, Cause: modelhosting.ErrRemote}
	}
	if output != nil && json.Unmarshal(response.Body, output) != nil {
		return modelhosting.ErrRemote
	}
	return nil
}

func (p *Provider) service(ctx context.Context, id string) (*service, error) {
	if !p.validID(id) {
		return nil, modelhosting.ErrSpec
	}
	var output service
	if err := p.request(ctx, http.MethodGet, id, nil, nil, &output); err != nil {
		if errors.Is(err, modelhosting.ErrMissing) {
			return nil, nil
		}
		return nil, err
	}
	if output.Name != id {
		return nil, modelhosting.ErrRemote
	}
	return &output, nil
}

func managed(serv *service) error {
	if serv == nil {
		return modelhosting.ErrMissing
	}
	if serv.Labels["managed-by"] != managedLabel {
		return modelhosting.ErrUnsupported
	}
	return nil
}

func (p *Provider) Deploy(ctx context.Context, spec modelhosting.Spec, options modelhosting.DeployOptions) (modelhosting.Endpoint, error) {
	var empty modelhosting.Endpoint
	if err := modelhosting.AssertDeployable(spec, p.Capabilities()); err != nil {
		return empty, err
	}
	region := p.region(spec.Region)
	if !regionID.MatchString(region) || options.Timeout < 0 {
		return empty, modelhosting.ErrSpec
	}
	input, err := buildService(spec, region, p.account)
	if err != nil {
		return empty, err
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 15 * time.Minute
	}
	work, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	parent := p.parent(region)
	id := parent + "/services/" + spec.Name
	current, err := p.service(work, id)
	if err != nil {
		return empty, err
	}
	if current == nil {
		if options.Progress != nil {
			options.Progress("cloud-run: creating " + id)
		}
		err = p.request(work, http.MethodPost, parent+"/services", url.Values{"serviceId": {spec.Name}}, input, nil)
	} else {
		if err := managed(current); err != nil {
			return empty, err
		}
		if options.Progress != nil {
			options.Progress("cloud-run: updating " + id)
		}
		input.Name = id
		err = p.request(work, http.MethodPatch, id, url.Values{"updateMask": {"ingress,invokerIamDisabled,template"}}, input, nil)
	}
	if err != nil {
		return empty, err
	}
	last := toEndpoint(service{Name: id})
	for {
		current, err = p.service(work, id)
		if current != nil {
			last = toEndpoint(*current)
			last.Accelerator = spec.Accelerator
			if last.Status != modelhosting.Deploying {
				if options.Progress != nil {
					options.Progress("cloud-run: " + string(last.Status))
				}
				return last, nil
			}
		}
		if work.Err() == nil && err != nil {
			return empty, err
		}
		timer := time.NewTimer(p.interval)
		select {
		case <-timer.C:
		case <-work.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return empty, ctx.Err()
			}
			last.Status, last.Error = modelhosting.Failed, fmt.Sprintf("not ready after %s", timeout)
			return last, nil
		}
	}
}

func (p *Provider) Get(ctx context.Context, id string) (*modelhosting.Endpoint, error) {
	current, err := p.service(ctx, id)
	if current == nil || err != nil {
		return nil, err
	}
	endpoint := toEndpoint(*current)
	return &endpoint, nil
}

func (p *Provider) List(ctx context.Context) ([]modelhosting.Endpoint, error) {
	regions := slices.Compact([]string{p.us, p.eu})
	listed := make([]modelhosting.Endpoint, 0)
	for _, region := range regions {
		seen := make(map[string]bool)
		var pageToken string
		for {
			query := make(url.Values)
			if pageToken != "" {
				query.Set("pageToken", pageToken)
			}
			var page struct {
				Services []service `json:"services"`
				Next     string    `json:"nextPageToken"`
			}
			if err := p.request(ctx, http.MethodGet, p.parent(region)+"/services", query, nil, &page); err != nil {
				return nil, err
			}
			for _, item := range page.Services {
				if item.Labels["managed-by"] == managedLabel && p.validID(item.Name) {
					listed = append(listed, toEndpoint(item))
				}
			}
			if page.Next == "" {
				break
			}
			if seen[page.Next] || len(seen) >= 1000 || len(page.Next) > 4096 {
				return nil, modelhosting.ErrRemote
			}
			seen[page.Next], pageToken = true, page.Next
		}
	}
	return listed, nil
}

func (p *Provider) Scale(ctx context.Context, id string, settings modelhosting.Scaling) (modelhosting.Endpoint, error) {
	var empty modelhosting.Endpoint
	if err := modelhosting.ValidateScaling(settings, p.Capabilities()); err != nil {
		return empty, err
	}
	current, err := p.service(ctx, id)
	if err != nil {
		return empty, err
	}
	if err := managed(current); err != nil {
		return empty, err
	}
	changes := scaling{settings.MinInstances, settings.MaxInstances}
	template := map[string]any{"scaling": changes}
	mask := "template.scaling"
	if settings.Concurrency > 0 {
		template["maxInstanceRequestConcurrency"] = settings.Concurrency
		mask += ",template.maxInstanceRequestConcurrency"
	}
	if err := p.request(ctx, http.MethodPatch, id, url.Values{"updateMask": {mask}}, map[string]any{"name": id, "template": template}, nil); err != nil {
		return empty, err
	}
	updated, err := p.Get(ctx, id)
	if err != nil {
		return empty, err
	}
	if updated != nil {
		return *updated, nil
	}
	current.Template.Scaling = changes
	if settings.Concurrency > 0 {
		current.Template.Concurrency = settings.Concurrency
	}
	return toEndpoint(*current), nil
}

func (p *Provider) Remove(ctx context.Context, id string) error {
	current, err := p.service(ctx, id)
	if current == nil || err != nil {
		return err
	}
	if err := managed(current); err != nil {
		return err
	}
	err = p.request(ctx, http.MethodDelete, id, nil, nil, nil)
	if errors.Is(err, modelhosting.ErrMissing) {
		return nil
	}
	return err
}

func (p *Provider) AuthHeaders(ctx context.Context, id string) (http.Header, error) {
	current, err := p.service(ctx, id)
	if err != nil {
		return nil, err
	}
	if current == nil || current.URI == "" {
		return nil, modelhosting.ErrMissing
	}
	serviceURL, err := url.Parse(current.URI)
	if err != nil || serviceURL.Scheme != "https" || serviceURL.Hostname() == "" || serviceURL.User != nil || serviceURL.RawQuery != "" || serviceURL.Fragment != "" {
		return nil, modelhosting.ErrRemote
	}
	if current.InvokerIAMDisabled {
		return make(http.Header), nil
	}
	token, err := p.tokens.get(ctx, current.URI)
	if err != nil {
		return nil, err
	}
	return http.Header{"Authorization": {"Bearer " + token}}, nil
}
