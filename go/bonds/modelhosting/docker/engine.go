package docker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

const engineOrigin = "http://molecule-docker.local"
const labelScope = "molecule.model-hosting.scope"
const labelName = "molecule.model-hosting.name"
const labelPort = "molecule.model-hosting.port"
const labelRegion = "molecule.model-hosting.region"
const labelAccelerator = "molecule.model-hosting.accelerator"

var apiSyntax = regexp.MustCompile("^v1\\.[0-9]{1,3}$")
var scopeSyntax = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,47}$")
var engineID = regexp.MustCompile("^[0-9a-f]{64}$")
var containerName = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,159}$")

func socketClient(socket string) (httpclient.Client, error) {
	if !filepath.IsAbs(socket) || strings.ContainsRune(socket, 0) {
		return nil, modelhosting.ErrSpec
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{MaxIdleConnsPerHost: 8, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "unix", socket)
	}}
	return nethttp.New(nethttp.Config{BaseURL: engineOrigin, Transport: transport, Timeout: 20 * time.Second, RejectRedirects: true, MaxResponseBytes: 32 << 20})
}

func (p *Provider) request(ctx context.Context, method, path string, query url.Values, body, target any, timeout time.Duration) (httpclient.Response, error) {
	response, err := p.engine.Do(ctx, httpclient.Request{
		Method: method, URL: p.config.EngineURL + "/" + p.config.APIVersion + path, Query: query, Body: body, Timeout: timeout,
	})
	if ctx.Err() != nil {
		return response, ctx.Err()
	}
	switch response.Status {
	case http.StatusNotFound:
		return response, modelhosting.ErrMissing
	case http.StatusNotModified:
		return response, nil
	}
	if err != nil || response.Status < 200 || response.Status >= 300 {
		return response, modelhosting.ErrRemote
	}
	if target != nil && json.Unmarshal(response.Body, target) != nil {
		return response, modelhosting.ErrRemote
	}
	return response, nil
}

func splitImage(image string) (string, string) {
	if strings.ContainsRune(image, '@') {
		return image, ""
	}
	last := strings.LastIndexByte(image, ':')
	if last > strings.LastIndexByte(image, '/') {
		return image[:last], image[last+1:]
	}
	return image, "latest"
}

func (p *Provider) pull(ctx context.Context, image string, timeout time.Duration) error {
	name, tag := splitImage(image)
	query := url.Values{"fromImage": {name}}
	if tag != "" {
		query.Set("tag", tag)
	}
	response, err := p.request(ctx, http.MethodPost, "/images/create", query, nil, nil, timeout)
	if err != nil {
		return err
	}
	s := bufio.NewScanner(bytes.NewReader(response.Body))
	s.Buffer(make([]byte, 4<<10), 1<<20)
	for s.Scan() {
		if len(bytes.TrimSpace(s.Bytes())) == 0 {
			continue
		}
		var progress struct {
			Error       string
			ErrorDetail *struct{ Message string }
		}
		if json.Unmarshal(s.Bytes(), &progress) != nil || progress.Error != "" || progress.ErrorDetail != nil && progress.ErrorDetail.Message != "" {
			return modelhosting.ErrRemote
		}
	}
	if s.Err() != nil {
		return modelhosting.ErrRemote
	}
	return nil
}

type container struct {
	ID      string
	Name    string
	Created string
	State   struct {
		Status  string
		Running bool
		Error   string
	}
	Config          struct{ Labels map[string]string }
	NetworkSettings struct {
		Ports map[string][]struct{ HostIP, HostPort string }
	}
}

func (p *Provider) inspect(ctx context.Context, id string) (container, error) {
	var item container
	if !engineID.MatchString(id) && (!strings.HasPrefix(id, p.prefix) || !containerName.MatchString(id)) {
		return item, modelhosting.ErrMissing
	}
	if _, err := p.request(ctx, http.MethodGet, "/containers/"+id+"/json", nil, nil, &item, 0); err != nil {
		return item, err
	}
	labels := item.Config.Labels
	if !engineID.MatchString(item.ID) || labels[labelScope] != p.config.Scope || !modelhosting.ValidEndpointName(labels[labelName]) {
		return container{}, modelhosting.ErrMissing
	}
	return item, nil
}

func (p *Provider) endpoint(item container) modelhosting.Endpoint {
	labels := item.Config.Labels
	name := labels[labelName]
	endpoint := modelhosting.Endpoint{
		ID: p.prefix + name, Name: name, Provider: p.Name(), Region: labels[labelRegion], Status: modelhosting.Deploying, CreatedAt: item.Created,
		Scaling: modelhosting.Scaling{MaxInstances: 1},
	}
	if json.Unmarshal([]byte(labels[labelAccelerator]), &endpoint.Accelerator) != nil {
		endpoint.Accelerator = modelhosting.Accelerator{Kind: modelhosting.CPU}
	}
	if endpoint.Region == "" {
		endpoint.Region = "local"
	}
	for _, port := range item.NetworkSettings.Ports[labels[labelPort]+"/tcp"] {
		if port.HostIP == p.config.BindAddress {
			if value, err := strconv.Atoi(port.HostPort); err == nil && value > 0 && value <= 65535 {
				endpoint.URL = "http://" + net.JoinHostPort(p.config.PublicHost, port.HostPort)
				break
			}
		}
	}
	switch item.State.Status {
	case "running":
		endpoint.Status = modelhosting.Ready
		endpoint.Scaling.MinInstances = 1
	case "exited":
		endpoint.Status = modelhosting.ScaledToZero
		if item.State.Error != "" {
			endpoint.Status = modelhosting.Failed
			endpoint.Error = "container exited with an engine error"
		}
	case "dead", "removing", "paused":
		endpoint.Status = modelhosting.Failed
		endpoint.Error = "container is unavailable"
	}
	return endpoint
}
