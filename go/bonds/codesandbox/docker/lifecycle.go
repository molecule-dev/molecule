package docker

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type inspectedMount struct{ Type, Name, Destination string }

type inspection struct {
	ID      string
	Image   string
	Created time.Time
	Config  struct {
		Image  string
		Labels map[string]string
	}
	State struct {
		Running   bool
		Paused    bool
		StartedAt time.Time
	}
	HostConfig struct {
		NanoCPUs      int64 `json:"NanoCpus"`
		Memory        int64
		PIDsLimit     int64 `json:"PidsLimit"`
		RestartPolicy struct{ Name string }
	}
	NetworkSettings struct {
		Ports map[string][]struct{ HostIP, HostPort string }
	}
	Mounts []inspectedMount
}

func (p *Provider) inspect(ctx context.Context, id string) (inspection, error) {
	if !idSyntax.MatchString(id) {
		return inspection{}, codesandbox.ErrNotFound
	}
	var result inspection
	if _, err := p.api(ctx, httpclient.Request{URL: "/containers/" + id + "/json"}, &result); err != nil {
		return inspection{}, err
	}
	if result.ID != id || result.Config.Labels[labelScope] != p.config.Scope {
		return inspection{}, codesandbox.ErrNotFound
	}
	return result, nil
}

func (p *Provider) Get(ctx context.Context, id string) (codesandbox.Sandbox, error) {
	if _, err := p.inspect(ctx, id); err != nil {
		return nil, err
	}
	return &sandbox{p, id}, nil
}

func (p *Provider) Describe(ctx context.Context, id string) (codesandbox.Descriptor, error) {
	value, err := p.inspect(ctx, id)
	if err != nil {
		return codesandbox.Descriptor{}, err
	}
	return p.descriptor(value), nil
}

func (p *Provider) descriptor(value inspection) codesandbox.Descriptor {
	labels := value.Config.Labels
	expires := p.deadline(value)
	status := codesandbox.Sleeping
	if value.State.Running && !value.State.Paused {
		status = codesandbox.Running
	}
	template := value.Config.Image
	if template == "" {
		template = value.Image
	}
	metadata := make(map[string]string)
	for key, label := range labels {
		if !strings.HasPrefix(key, "molecule.sandbox.") {
			metadata[key] = label
		}
	}
	return codesandbox.Descriptor{ID: value.ID, ProjectID: labels[labelProject], Status: status, Labels: metadata,
		CreatedAt: value.Created, StartedAt: value.State.StartedAt, EndsAt: expires,
		Template: labels[labelTemplate], TemplateRef: template, VolumeName: labels[labelVolume], Ports: p.previewMappings(value)}
}

func mergePorts(a, b []int) []int {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	seen := make(map[int]struct{}, len(a)+len(b))
	out := make([]int, 0, len(a)+len(b))
	for _, list := range [][]int{a, b} {
		for _, port := range list {
			if port < 1 || port > 65535 {
				continue
			}
			if _, ok := seen[port]; ok {
				continue
			}
			seen[port] = struct{}{}
			out = append(out, port)
		}
	}
	slices.Sort(out)
	return out
}

func (p *Provider) allowedPreviewPorts(value inspection) []int {
	var extra []int
	if raw := value.Config.Labels[labelPorts]; raw != "" {
		for part := range strings.SplitSeq(raw, ",") {
			if port, err := strconv.Atoi(strings.TrimSpace(part)); err == nil && port >= 1 && port <= 65535 {
				extra = append(extra, port)
			}
		}
	}
	return mergePorts(p.config.PreviewPorts, extra)
}

func (p *Provider) previewMappings(value inspection) []codesandbox.PortMapping {
	ports := []codesandbox.PortMapping{}
	if !value.State.Running || value.State.Paused {
		return ports
	}
	seen := make(map[codesandbox.PortMapping]bool)
	for _, guest := range p.allowedPreviewPorts(value) {
		for _, binding := range value.NetworkSettings.Ports[strconv.Itoa(guest)+"/tcp"] {
			hostPort, err := strconv.Atoi(binding.HostPort)
			if err != nil || hostPort < 1 || hostPort > 65535 || binding.HostIP != p.publishHostIP {
				continue
			}
			host := binding.HostIP
			if isWildcardIP(host) {
				if p.remoteHost != "" {
					host = p.remoteHost
				} else {
					host = "127.0.0.1"
				}
			}
			mapping := codesandbox.PortMapping{SandboxPort: guest, Host: host, Port: hostPort}
			if !seen[mapping] {
				ports = append(ports, mapping)
				seen[mapping] = true
			}
		}
	}
	return ports
}

func (p *Provider) deadline(value inspection) time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	expires := p.leases[value.ID]
	if expires.IsZero() {
		expires, _ = time.Parse(time.RFC3339Nano, value.Config.Labels[labelDeadline])
	}
	return expires
}

func (p *Provider) List(ctx context.Context, options codesandbox.Query) ([]codesandbox.Descriptor, error) {
	if (options.ProjectID != "" && !nameSyntax.MatchString(options.ProjectID)) || options.Validate() != nil {
		return nil, codesandbox.ErrInput
	}
	labels := []string{labelScope + "=" + p.config.Scope}
	if options.ProjectID != "" {
		labels = append(labels, labelProject+"="+options.ProjectID)
	}
	filter, _ := json.Marshal(map[string][]string{"label": labels})
	var entries []struct{ ID string }
	if _, err := p.api(ctx, httpclient.Request{URL: "/containers/json", Query: url.Values{"all": {"1"}, "filters": {string(filter)}}}, &entries); err != nil {
		return nil, err
	}
	result := make([]codesandbox.Descriptor, 0, len(entries))
	for _, entry := range entries {
		sandbox, err := p.Describe(ctx, entry.ID)
		if errors.Is(err, codesandbox.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if options.Matches(sandbox) {
			result = append(result, sandbox)
		}
	}
	slices.SortFunc(result, func(a, b codesandbox.Descriptor) int { return strings.Compare(a.ID, b.ID) })
	return result, nil
}

func (p *Provider) Destroy(ctx context.Context, id string) error {
	if _, err := p.inspect(ctx, id); err != nil {
		if errors.Is(err, codesandbox.ErrNotFound) {
			return nil
		}
		return err
	}
	_, err := p.api(ctx, httpclient.Request{Method: http.MethodDelete, URL: "/containers/" + id, Query: url.Values{"force": {"true"}}}, nil)
	if err == nil || errors.Is(err, codesandbox.ErrNotFound) {
		p.mu.Lock()
		delete(p.leases, id)
		p.mu.Unlock()
		return nil
	}
	return err
}

func (s *sandbox) usable(ctx context.Context, running bool) (inspection, error) {
	value, err := s.provider.inspect(ctx, s.id)
	if err != nil {
		return inspection{}, err
	}
	if deadline := s.provider.deadline(value); !deadline.IsZero() && !time.Now().Before(deadline) {
		return inspection{}, codesandbox.ErrNotFound
	}
	if running && (!value.State.Running || value.State.Paused) {
		return inspection{}, codesandbox.ErrUnsupported
	}
	return value, nil
}

func (s *sandbox) PreviewURL(port int) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	value, err := s.usable(ctx, true)
	if err != nil {
		return "", err
	}
	if !slices.Contains(s.provider.allowedPreviewPorts(value), port) {
		return "", codesandbox.ErrUnsupported
	}
	for _, binding := range s.provider.previewMappings(value) {
		if binding.SandboxPort == port {
			if tpl := s.provider.config.PreviewURLTemplate; tpl != "" {
				return strings.ReplaceAll(tpl, "{port}", strconv.Itoa(binding.Port)), nil
			}
			return "http://" + binding.Host + ":" + strconv.Itoa(binding.Port), nil
		}
	}
	return "", codesandbox.ErrUnsupported
}

func (s *sandbox) Sleep(ctx context.Context) error {
	value, err := s.usable(ctx, false)
	if err != nil || value.State.Paused || !value.State.Running {
		return err
	}
	response, err := s.provider.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/containers/" + s.id + "/pause"}, nil)
	if err != nil && ctx.Err() == nil {
		if current, check := s.provider.inspect(ctx, s.id); check == nil && current.State.Paused {
			return nil
		}
		var problem struct{ Message string }
		if json.Unmarshal(response.Body, &problem) == nil && strings.Contains(problem.Message, "freezer not supported") {
			return codesandbox.ErrUnsupported
		}
	}
	return err
}

func (s *sandbox) Wake(ctx context.Context) error {
	value, err := s.usable(ctx, false)
	if err != nil || value.State.Running && !value.State.Paused {
		return err
	}
	action := "/start"
	if value.State.Paused {
		action = "/unpause"
	}
	_, err = s.provider.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/containers/" + s.id + action}, nil)
	if err != nil && ctx.Err() == nil {
		if current, check := s.provider.inspect(ctx, s.id); check == nil && current.State.Running && !current.State.Paused {
			return nil
		}
	}
	return err
}

func (s *sandbox) Start(ctx context.Context) error { return s.Wake(ctx) }

func (s *sandbox) Stop(ctx context.Context) error {
	value, err := s.usable(ctx, false)
	if err != nil || !value.State.Running {
		return err
	}
	if value.State.Paused {
		if err := s.Wake(ctx); err != nil {
			return err
		}
	}
	_, err = s.provider.api(ctx, httpclient.Request{Method: http.MethodPost,
		URL: "/containers/" + s.id + "/stop", Query: url.Values{"t": {"2"}}}, nil)
	if err != nil && ctx.Err() == nil {
		if current, check := s.usable(ctx, false); check == nil && !current.State.Running {
			return nil
		}
	}
	return err
}

func (s *sandbox) Hibernate(ctx context.Context) (codesandbox.Hibernation, error) {
	if err := s.Sleep(ctx); err != nil {
		if !errors.Is(err, codesandbox.ErrUnsupported) {
			return codesandbox.Hibernation{}, err
		}
		before, err := s.usable(ctx, false)
		if err != nil {
			return codesandbox.Hibernation{}, err
		}
		volume := before.Config.Labels[labelVolume]
		persistent := volume != "" && slices.ContainsFunc(before.Mounts, func(mount inspectedMount) bool {
			return mount.Type == "volume" && mount.Name == volume && mount.Destination == "/workspace"
		})
		if !persistent {
			return codesandbox.Hibernation{}, codesandbox.ErrUnsupported
		}
		// The daemon explicitly reported that freezing is unavailable. An owned
		// stopped container can still retain its workspace for a subsequent start.
		_, err = s.provider.api(ctx, httpclient.Request{Method: http.MethodPost,
			URL: "/containers/" + s.id + "/stop", Query: url.Values{"t": {"2"}}}, nil)
		if err != nil && ctx.Err() != nil {
			return codesandbox.Hibernation{}, err
		}
		current, check := s.provider.inspect(ctx, s.id)
		if check != nil {
			return codesandbox.Hibernation{}, errors.Join(err, check)
		}
		if current.State.Paused {
			return codesandbox.Hibernation{ProcessesPreserved: true, Mechanism: "pause"}, nil
		}
		if current.State.Running {
			return codesandbox.Hibernation{}, errors.Join(err, codesandbox.ErrUpstream)
		}
		return codesandbox.Hibernation{Mechanism: "stop", Detail: "Docker freezer unavailable"}, nil
	}
	current, err := s.provider.inspect(ctx, s.id)
	if err != nil {
		return codesandbox.Hibernation{}, err
	}
	switch {
	case current.State.Paused:
		return codesandbox.Hibernation{ProcessesPreserved: true, Mechanism: "pause"}, nil
	case !current.State.Running:
		return codesandbox.Hibernation{Mechanism: "stop"}, nil
	default:
		return codesandbox.Hibernation{}, codesandbox.ErrUpstream
	}
}

func (s *sandbox) Resume(ctx context.Context) (codesandbox.Hibernation, error) {
	before, err := s.usable(ctx, false)
	if err != nil {
		return codesandbox.Hibernation{}, err
	}
	if err := s.Wake(ctx); err != nil {
		return codesandbox.Hibernation{}, err
	}
	current, err := s.provider.inspect(ctx, s.id)
	if err != nil {
		return codesandbox.Hibernation{}, err
	}
	if !current.State.Running || current.State.Paused {
		return codesandbox.Hibernation{}, codesandbox.ErrUpstream
	}
	if before.State.Running && !before.State.StartedAt.IsZero() && before.State.StartedAt.Equal(current.State.StartedAt) {
		mechanism := "running"
		if before.State.Paused {
			mechanism = "unpause"
		}
		return codesandbox.Hibernation{ProcessesPreserved: true, Mechanism: mechanism}, nil
	}
	return codesandbox.Hibernation{Mechanism: "start"}, nil
}

func (s *sandbox) KeepAlive(ctx context.Context, duration time.Duration) error {
	if !validLifetime(duration) {
		return codesandbox.ErrInput
	}
	if _, err := s.usable(ctx, false); err != nil {
		return err
	}
	s.provider.mu.Lock()
	defer s.provider.mu.Unlock()
	s.provider.leases[s.id] = time.Now().UTC().Add(duration)
	return nil
}
