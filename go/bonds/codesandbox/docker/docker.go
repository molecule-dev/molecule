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
const labelPorts = "molecule.sandbox.ports"
const labelTemplateID = "molecule.sandbox.template.id"
const labelTemplateLabel = "molecule.sandbox.template.label"
const dockerOrigin = "http://docker.local"
const maxReply = 32 << 20
const defaultTemplateRepository = "molecule-sandbox-template"
const defaultRegistryAuth = "e30="
const defaultEgressProbeTargets = "1.1.1.1:443,8.8.8.8:443"

type Config struct {
	// Scope must be a stable application-owned identifier. Only matching resources are managed.
	Scope                string
	SocketPath           string
	Host                 string
	Port                 int
	PublishHostIP        string
	PreviewURLTemplate   string
	BaseImage            string
	Templates            map[string]string
	TemplateRepository   string
	TemplateRegistry     string
	TemplateRegistryAuth string
	EgressProbeTargets   string
	AllowedHostPorts     string
	CPU                  float64
	MemoryMB             int64
	PreviewPorts         []int
	Lifetime             time.Duration
	Client               httpclient.Client
	// DialHijack opens a raw connection to the Docker Engine for HTTP/1.1 exec stream hijacking.
	// When omitted and Client is nil, New wires it from the configured unix socket or TCP host.
	DialHijack func(context.Context) (net.Conn, error)
}

type Provider struct {
	config        Config
	client        httpclient.Client
	dialHijack    func(context.Context) (net.Conn, error)
	hijackHost    string
	publishHostIP string
	remoteHost    string
	localDaemon   bool
	mu            sync.Mutex
	leases        map[string]time.Time
}

type sandbox struct {
	provider *Provider
	id       string
}

var _ codesandbox.Provider = (*Provider)(nil)
var _ codesandbox.HostingProvider = (*Provider)(nil)
var _ codesandbox.LifecycleController = (*sandbox)(nil)
var _ codesandbox.ProcessSpawner = (*sandbox)(nil)
var _ codesandbox.TemplateProvider = (*Provider)(nil)
var _ codesandbox.TemplatePublisher = (*Provider)(nil)
var _ codesandbox.EgressVerifier = (*Provider)(nil)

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
	if config.TemplateRepository == "" {
		if env := strings.TrimSpace(os.Getenv("SANDBOX_TEMPLATE_REPOSITORY")); env != "" {
			config.TemplateRepository = env
		} else {
			config.TemplateRepository = defaultTemplateRepository
		}
	}
	if config.TemplateRegistry == "" {
		config.TemplateRegistry = strings.TrimSpace(os.Getenv("SANDBOX_TEMPLATE_REGISTRY"))
	}
	config.TemplateRegistry = strings.TrimSuffix(config.TemplateRegistry, "/")
	if config.TemplateRegistryAuth == "" {
		if env := strings.TrimSpace(os.Getenv("SANDBOX_TEMPLATE_REGISTRY_AUTH")); env != "" {
			config.TemplateRegistryAuth = env
		} else {
			config.TemplateRegistryAuth = defaultRegistryAuth
		}
	}
	if config.EgressProbeTargets == "" {
		if env := strings.TrimSpace(os.Getenv("SANDBOX_EGRESS_PROBE_TARGETS")); env != "" {
			config.EgressProbeTargets = env
		} else {
			config.EgressProbeTargets = defaultEgressProbeTargets
		}
	}
	if config.AllowedHostPorts == "" {
		config.AllowedHostPorts = strings.TrimSpace(os.Getenv("SANDBOX_ALLOWED_HOST_PORTS"))
	}
	publishHostIP, err := resolvePublishHostIP(config.PublishHostIP)
	if err != nil {
		return nil, err
	}
	dialHijack := config.DialHijack
	hijackHost := "docker.local"
	remoteHost := config.Host
	localDaemon := config.Client == nil
	if localDaemon {
		endpoint, err := resolveDockerEndpoint(config)
		if err != nil {
			return nil, err
		}
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		if endpoint.socketPath != "" {
			config.SocketPath = endpoint.socketPath
			dialFn := func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", endpoint.socketPath)
			}
			transport := &http.Transport{MaxIdleConnsPerHost: 16, DisableCompression: true, DialContext: dialFn}
			config.Client, err = nethttp.New(nethttp.Config{BaseURL: dockerOrigin, Timeout: 30 * time.Second, Transport: transport, RejectRedirects: true, MaxResponseBytes: maxReply})
			if err != nil {
				return nil, codesandbox.ErrInput
			}
			if dialHijack == nil {
				dialHijack = func(ctx context.Context) (net.Conn, error) {
					return dialer.DialContext(ctx, "unix", endpoint.socketPath)
				}
			}
		} else {
			remoteHost = endpoint.host
			addr := net.JoinHostPort(endpoint.host, strconv.Itoa(endpoint.port))
			hijackHost = addr
			baseURL := "http://" + addr
			transport := &http.Transport{MaxIdleConnsPerHost: 16, DisableCompression: true, DialContext: dialer.DialContext}
			config.Client, err = nethttp.New(nethttp.Config{BaseURL: baseURL, Timeout: 30 * time.Second, Transport: transport, RejectRedirects: true, MaxResponseBytes: maxReply})
			if err != nil {
				return nil, codesandbox.ErrInput
			}
			if dialHijack == nil {
				dialHijack = func(ctx context.Context) (net.Conn, error) {
					return dialer.DialContext(ctx, "tcp", addr)
				}
			}
		}
	}
	return &Provider{
		config:        config,
		client:        config.Client,
		dialHijack:    dialHijack,
		hijackHost:    hijackHost,
		publishHostIP: publishHostIP,
		remoteHost:    remoteHost,
		localDaemon:   localDaemon,
		leases:        make(map[string]time.Time),
	}, nil
}

func (*Provider) Name() string { return "docker" }
func (*Provider) HostingCapabilities() codesandbox.HostingCapabilities {
	return codesandbox.HostingCapabilities{LongLived: true, Routable: true}
}
func (s *sandbox) ID() string { return s.id }

type dockerEndpoint struct {
	socketPath string
	host       string
	port       int
}

func envTruthy(key string) bool {
	v := strings.TrimSpace(os.Getenv(key))
	return v == "1" || strings.EqualFold(v, "true")
}

func isProductionEnv() bool {
	return strings.EqualFold(strings.TrimSpace(os.Getenv("NODE_ENV")), "production")
}

func isWildcardIP(ip string) bool {
	parsed := net.ParseIP(ip)
	return parsed != nil && parsed.IsUnspecified()
}

func resolvePublishHostIP(configured string) (string, error) {
	ip := strings.TrimSpace(configured)
	if ip == "" {
		ip = strings.TrimSpace(os.Getenv("DOCKER_PUBLISH_HOST_IP"))
	}
	if ip == "" {
		ip = "127.0.0.1"
	}
	if net.ParseIP(ip) == nil {
		return "", codesandbox.ErrInput
	}
	if isWildcardIP(ip) && isProductionEnv() && !envTruthy("MOL_DOCKER_ALLOW_PUBLIC_BINDS") {
		return "", codesandbox.ErrInput
	}
	return ip, nil
}

func resolveDockerEndpoint(config Config) (dockerEndpoint, error) {
	if config.Host != "" {
		port := config.Port
		if port == 0 {
			port = 2375
		}
		if port < 1 || port > 65535 || strings.ContainsAny(config.Host, " \t\r\n/\\") {
			return dockerEndpoint{}, codesandbox.ErrInput
		}
		return dockerEndpoint{host: config.Host, port: port}, nil
	}
	socketPath := config.SocketPath
	if socketPath == "" {
		socketPath = os.Getenv("DOCKER_SOCKET_PATH")
	}
	if socketPath == "" {
		if rawHost := strings.TrimSpace(os.Getenv("DOCKER_HOST")); rawHost != "" {
			if path, ok := strings.CutPrefix(rawHost, "unix://"); ok {
				socketPath = path
			} else if strings.HasPrefix(rawHost, "tcp://") || strings.HasPrefix(rawHost, "http://") {
				if isProductionEnv() && !envTruthy("MOL_DOCKER_ALLOW_PLAIN_TCP") {
					return dockerEndpoint{}, codesandbox.ErrUnsupported
				}
				parsed, err := url.Parse(rawHost)
				if err != nil || parsed.Hostname() == "" {
					return dockerEndpoint{}, codesandbox.ErrInput
				}
				port := 2375
				if parsed.Port() != "" {
					p, err := strconv.Atoi(parsed.Port())
					if err != nil || p < 1 || p > 65535 {
						return dockerEndpoint{}, codesandbox.ErrInput
					}
					port = p
				}
				return dockerEndpoint{host: parsed.Hostname(), port: port}, nil
			} else {
				return dockerEndpoint{}, codesandbox.ErrUnsupported
			}
		}
	}
	if socketPath == "" {
		socketPath = "/var/run/docker.sock"
	}
	if !filepath.IsAbs(socketPath) || strings.ContainsRune(socketPath, 0) {
		return dockerEndpoint{}, codesandbox.ErrInput
	}
	return dockerEndpoint{socketPath: socketPath}, nil
}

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
		if mapped, ok := p.config.Templates[input.Template]; ok {
			image = mapped
		} else {
			if err := validateTemplateID(input.Template); err != nil {
				return nil, err
			}
			tpl, err := p.GetTemplate(ctx, input.Template)
			if err != nil {
				return nil, err
			}
			if tpl == nil {
				return nil, codesandbox.ErrNotFound
			}
			image = tpl.Ref
		}
	} else if input.Image != "" {
		if !imageSyntax.MatchString(input.Image) {
			return nil, codesandbox.ErrInput
		}
		image = input.Image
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
	ports := mergePorts(p.config.PreviewPorts, input.PublishPorts)
	if len(input.PublishPorts) > 0 {
		parts := make([]string, 0, len(input.PublishPorts))
		for _, port := range mergePorts(nil, input.PublishPorts) {
			parts = append(parts, strconv.Itoa(port))
		}
		labels[labelPorts] = strings.Join(parts, ",")
	}
	if len(ports) > 0 {
		if err := p.ensurePreviewNetwork(ctx); err != nil {
			return nil, err
		}
		host["NetworkMode"] = p.networkName()
		bindings := make(map[string][]map[string]string)
		exposed := make(map[string]struct{})
		for _, port := range ports {
			key := strconv.Itoa(port) + "/tcp"
			bindings[key] = []map[string]string{{"HostIp": p.publishHostIP, "HostPort": "0"}}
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
