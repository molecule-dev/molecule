// Package docker provides scoped code sandboxes on a local Docker Engine.
package docker

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const labelScope = "molecule.sandbox.scope"
const labelProject = "molecule.sandbox.project"
const labelTemplate = "molecule.sandbox.template"
const labelDeadline = "molecule.sandbox.deadline"
const labelVolume = "molecule.sandbox.volume"
const dockerOrigin = "http://docker.local"
const maxReply = 32 << 20

type Config struct {
	// Scope must be a stable application-owned identifier. Only matching resources are managed.
	Scope        string
	SocketPath   string
	BaseImage    string
	Templates    map[string]string
	CPU          float64
	MemoryMB     int64
	PreviewPorts []int
	Lifetime     time.Duration
	Client       httpclient.Client
}

type Provider struct {
	config      Config
	client      httpclient.Client
	localDaemon bool
	mu          sync.Mutex
	leases      map[string]time.Time
}

type sandbox struct {
	provider *Provider
	id       string
}

var _ codesandbox.Provider = (*Provider)(nil)
var _ codesandbox.LifecycleController = (*sandbox)(nil)

var scopeSyntax = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,47}$`)
var nameSyntax = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)
var imageSyntax = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,255}$`)
var idSyntax = regexp.MustCompile(`^[0-9a-f]{64}$`)
var envSyntax = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,199}$`)

func New(config Config) (*Provider, error) {
	if config.BaseImage == "" {
		config.BaseImage = "node:22-slim"
	}
	if config.CPU == 0 {
		config.CPU = 1
	}
	if config.MemoryMB == 0 {
		config.MemoryMB = 256
	}
	if config.Lifetime == 0 {
		config.Lifetime = time.Hour
	}
	if !scopeSyntax.MatchString(config.Scope) || !imageSyntax.MatchString(config.BaseImage) ||
		!(config.CPU >= .1 && config.CPU <= 16) || config.MemoryMB < 64 || config.MemoryMB > 8192 || !validLifetime(config.Lifetime) ||
		len(config.PreviewPorts) > 16 {
		return nil, codesandbox.ErrInput
	}
	for name, image := range config.Templates {
		if !nameSyntax.MatchString(name) || !imageSyntax.MatchString(image) {
			return nil, codesandbox.ErrInput
		}
	}
	for _, port := range config.PreviewPorts {
		if port < 1024 || port > 65535 {
			return nil, codesandbox.ErrInput
		}
	}
	config.Templates = maps.Clone(config.Templates)
	config.PreviewPorts = slices.Clone(config.PreviewPorts)
	localDaemon := config.Client == nil
	if localDaemon {
		if config.SocketPath == "" {
			config.SocketPath = os.Getenv("DOCKER_SOCKET_PATH")
		}
		if config.SocketPath == "" {
			if host := os.Getenv("DOCKER_HOST"); host != "" {
				var ok bool
				config.SocketPath, ok = strings.CutPrefix(host, "unix://")
				if !ok {
					return nil, codesandbox.ErrUnsupported
				}
			}
		}
		if config.SocketPath == "" {
			config.SocketPath = "/var/run/docker.sock"
		}
		if !filepath.IsAbs(config.SocketPath) || strings.ContainsRune(config.SocketPath, 0) {
			return nil, codesandbox.ErrInput
		}
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		transport := &http.Transport{MaxIdleConnsPerHost: 16, DisableCompression: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", config.SocketPath)
		}}
		var err error
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: dockerOrigin, Timeout: 30 * time.Second, Transport: transport, RejectRedirects: true, MaxResponseBytes: maxReply})
		if err != nil {
			return nil, codesandbox.ErrInput
		}
	}
	return &Provider{config: config, client: config.Client, localDaemon: localDaemon, leases: make(map[string]time.Time)}, nil
}

func (*Provider) Name() string { return "docker" }
func (s *sandbox) ID() string  { return s.id }

func validLifetime(lifetime time.Duration) bool {
	return lifetime >= time.Second && lifetime <= 7*24*time.Hour
}

func (p *Provider) api(ctx context.Context, input httpclient.Request, target any) (httpclient.Response, error) {
	response, err := p.client.Do(ctx, input)
	if ctx.Err() != nil {
		return response, ctx.Err()
	}
	switch response.Status {
	case http.StatusNotFound:
		return response, codesandbox.ErrNotFound
	case http.StatusNotModified:
		return response, nil
	}
	if err != nil || response.Status < 200 || response.Status >= 300 {
		return response, codesandbox.ErrUpstream
	}
	if target != nil && json.Unmarshal(response.Body, target) != nil {
		return response, codesandbox.ErrOutput
	}
	return response, nil
}

func (p *Provider) Create(ctx context.Context, input codesandbox.Create) (codesandbox.Sandbox, error) {
	if input.ValidateStartup() != nil || !nameSyntax.MatchString(input.ProjectID) || len(input.Labels) > 32 || input.Ephemeral && input.VolumeName != "" {
		return nil, codesandbox.ErrInput
	}
	image := p.config.BaseImage
	if input.Template != "" {
		var ok bool
		image, ok = p.config.Templates[input.Template]
		if !ok {
			return nil, codesandbox.ErrInput
		}
	}
	lifetime := input.Lifetime
	if lifetime == 0 {
		lifetime = p.config.Lifetime
	}
	if !validLifetime(lifetime) {
		return nil, codesandbox.ErrInput
	}
	env, err := environment(input.Env)
	if err != nil {
		return nil, err
	}
	labels := make(map[string]string, len(input.Labels)+5)
	for name, value := range input.Labels {
		if !nameSyntax.MatchString(name) || strings.HasPrefix(name, "molecule.sandbox.") || len(value) > 2048 || strings.ContainsRune(value, 0) {
			return nil, codesandbox.ErrInput
		}
		labels[name] = value
	}
	labels[labelScope], labels[labelProject], labels[labelTemplate] = p.config.Scope, input.ProjectID, input.Template
	labels[labelDeadline] = time.Now().UTC().Add(lifetime).Format(time.RFC3339Nano)
	host := map[string]any{
		"NetworkMode": "none", "ReadonlyRootfs": true, "CapDrop": []string{"ALL"}, "SecurityOpt": []string{"no-new-privileges"},
		"PidsLimit": 128, "Memory": p.config.MemoryMB << 20, "MemorySwap": p.config.MemoryMB << 21,
		"NanoCpus": int64(p.config.CPU * 1e9), "Init": true,
		"LogConfig": map[string]any{"Type": "local", "Config": map[string]string{"max-size": "1m", "max-file": "2"}},
	}
	limits, err := p.limits(input.Resources)
	if err != nil {
		return nil, err
	}
	if len(limits) != 0 {
		if err := p.checkResourceSupport(ctx, input.Resources); err != nil {
			return nil, err
		}
	}
	maps.Copy(host, limits)
	const writable = "rw,noexec,nosuid,nodev,size=256m,mode=0700,uid=65534,gid=65534"
	tmpfs := map[string]string{"/tmp": writable, "/workspace": "rw,nosuid,nodev,size=256m,mode=0700,uid=65534,gid=65534"}
	host["Tmpfs"] = tmpfs
	if input.VolumeName != "" {
		target, err := workspacePath(input.VolumeMountPath, true)
		if err != nil {
			return nil, err
		}
		if err := p.requireVolume(ctx, input.VolumeName); err != nil {
			return nil, err
		}
		if target == "/workspace" {
			delete(tmpfs, target)
		}
		host["Mounts"] = []map[string]any{{"Type": "volume", "Source": input.VolumeName, "Target": target, "VolumeOptions": map[string]bool{"NoCopy": true}}}
		labels[labelVolume] = input.VolumeName
	} else if input.VolumeMountPath != "" {
		return nil, codesandbox.ErrInput
	}
	body := map[string]any{
		"Image": image, "Labels": labels, "Env": env, "User": "65534:65534", "WorkingDir": "/workspace", "HostConfig": host,
		"Entrypoint": []string{"/bin/sh", "-c"}, "Cmd": []string{"trap 'exit 0' TERM INT; while :; do sleep 60 & wait $!; done"},
	}
	if input.Command != nil {
		body["Entrypoint"], body["Cmd"] = input.Command[:1], input.Command[1:]
	}
	if input.RestartPolicy != "" {
		host["RestartPolicy"] = map[string]string{"Name": string(input.RestartPolicy)}
	}
	if len(p.config.PreviewPorts) > 0 {
		if err := p.ensurePreviewNetwork(ctx); err != nil {
			return nil, err
		}
		host["NetworkMode"] = p.networkName()
		bindings := make(map[string][]map[string]string)
		exposed := make(map[string]struct{})
		for _, port := range p.config.PreviewPorts {
			key := strconv.Itoa(port) + "/tcp"
			bindings[key] = []map[string]string{{"HostIp": "127.0.0.1", "HostPort": "0"}}
			exposed[key] = struct{}{}
		}
		host["PortBindings"], body["ExposedPorts"] = bindings, exposed
	}
	name := p.config.Scope + "-sandbox-" + uuid.New()
	var created struct{ ID string }
	if _, err := p.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/containers/create", Query: url.Values{"name": {name}}, Body: body}, &created); err != nil {
		return nil, err
	}
	if !idSyntax.MatchString(created.ID) {
		return nil, codesandbox.ErrOutput
	}
	if _, err := p.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/containers/" + created.ID + "/start"}, nil); err != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		return nil, errors.Join(err, p.Destroy(cleanup, created.ID))
	}
	return &sandbox{p, created.ID}, nil
}

func environment(values map[string]string) ([]string, error) {
	if len(values) > 128 {
		return nil, codesandbox.ErrInput
	}
	result := make([]string, 0, len(values))
	for _, name := range slices.Sorted(maps.Keys(values)) {
		value := values[name]
		if !envSyntax.MatchString(name) || len(value) > 16<<10 || strings.ContainsRune(value, 0) {
			return nil, codesandbox.ErrInput
		}
		result = append(result, name+"="+value)
	}
	return result, nil
}
