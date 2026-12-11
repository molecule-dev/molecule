package docker

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const volumeInitImage = "alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f"
const labelManagedVolume = "molecule.sandbox.managed-volume"

var _ codesandbox.VolumeProvider = (*Provider)(nil)

type localVolume struct {
	Name, Driver, CreatedAt string
	Labels, Options         map[string]string
	UsageData               *struct{ Size *int64 }
}

func (v localVolume) ownedBy(scope string) bool {
	return nameSyntax.MatchString(v.Name) && v.Driver == "local" && len(v.Options) == 0 && v.Labels[labelScope] == scope
}

func (p *Provider) inspectVolume(ctx context.Context, name string) (localVolume, error) {
	if !nameSyntax.MatchString(name) {
		return localVolume{}, codesandbox.ErrInput
	}
	var volume localVolume
	if _, err := p.api(ctx, httpclient.Request{URL: "/volumes/" + name}, &volume); err != nil {
		return localVolume{}, err
	}
	if volume.Name != name {
		return localVolume{}, codesandbox.ErrOutput
	}
	return volume, nil
}

func (p *Provider) requireVolume(ctx context.Context, name string) error {
	volume, err := p.inspectVolume(ctx, name)
	if err != nil {
		return err
	}
	if !volume.ownedBy(p.config.Scope) {
		return codesandbox.ErrNotFound
	}
	return nil
}

func (p *Provider) VolumeExists(ctx context.Context, name string) (bool, error) {
	err := p.requireVolume(ctx, name)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

// CreateVolume initializes a scope-owned local volume for the unprivileged workspace user.
// The pinned Alpine image must already be available to the Docker Engine.
func (p *Provider) CreateVolume(ctx context.Context, name string) error {
	if !strings.HasPrefix(name, p.config.Scope+"-") || !nameSyntax.MatchString(name) {
		return codesandbox.ErrInput
	}
	volume, err := p.inspectVolume(ctx, name)
	if errors.Is(err, codesandbox.ErrNotFound) {
		body := map[string]any{"Name": name, "Driver": "local", "Labels": map[string]string{labelScope: p.config.Scope, labelManagedVolume: "true"}}
		if _, err := p.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/volumes/create", Body: body}, &volume); err != nil {
			return err
		}
		if volume.Name != name || !volume.ownedBy(p.config.Scope) || volume.Labels[labelManagedVolume] != "true" {
			return codesandbox.ErrNotFound
		}
	} else if err != nil {
		return err
	}
	if !volume.ownedBy(p.config.Scope) {
		return codesandbox.ErrNotFound
	}
	if volume.Labels[labelManagedVolume] != "true" {
		return nil
	}
	return p.initializeVolume(ctx, name)
}

func (p *Provider) initializeVolume(ctx context.Context, name string) (result error) {
	const mount = "/molecule-volume"
	options := map[string]any{
		"NetworkMode": "none", "ReadonlyRootfs": true, "CapDrop": []string{"ALL"}, "CapAdd": []string{"CHOWN"},
		"SecurityOpt": []string{"no-new-privileges"}, "PidsLimit": 8, "Memory": 32 << 20,
		"Mounts": []map[string]any{{"Type": "volume", "Source": name, "Target": mount, "VolumeOptions": map[string]bool{"NoCopy": true}}},
	}
	body := map[string]any{"Image": volumeInitImage, "User": "0:0", "HostConfig": options,
		"Entrypoint": []string{"/bin/busybox"}, "Cmd": []string{"chown", "65534:65534", mount}}
	var created struct{ ID string }
	path := p.config.Scope + "-volume-init-" + uuid.New()
	if _, err := p.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/containers/create", Query: url.Values{"name": {path}}, Body: body}, &created); err != nil {
		return err
	}
	if !idSyntax.MatchString(created.ID) {
		return codesandbox.ErrOutput
	}
	container := "/containers/" + created.ID
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_, err := p.api(cleanup, httpclient.Request{Method: http.MethodDelete, URL: container, Query: url.Values{"force": {"true"}}}, nil)
		if err != nil && !errors.Is(err, codesandbox.ErrNotFound) {
			result = errors.Join(result, err)
		}
	}()
	if _, err := p.api(ctx, httpclient.Request{Method: http.MethodPost, URL: container + "/start"}, nil); err != nil {
		return err
	}
	var exited struct{ StatusCode *int }
	if _, err := p.api(ctx, httpclient.Request{Method: http.MethodPost, URL: container + "/wait", Query: url.Values{"condition": {"not-running"}}}, &exited); err != nil {
		return err
	}
	if exited.StatusCode == nil || *exited.StatusCode != 0 {
		return codesandbox.ErrUpstream
	}
	return nil
}

func (p *Provider) RemoveVolume(ctx context.Context, name string) error {
	if err := p.requireVolume(ctx, name); err != nil {
		if errors.Is(err, codesandbox.ErrNotFound) {
			return nil
		}
		return err
	}
	_, err := p.api(ctx, httpclient.Request{Method: http.MethodDelete, URL: "/volumes/" + name}, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (p *Provider) volumes(ctx context.Context, dangling bool) ([]localVolume, error) {
	filters := map[string][]string{"label": {labelScope + "=" + p.config.Scope}}
	if dangling {
		filters["dangling"] = []string{"true"}
	}
	filter, _ := json.Marshal(filters)
	var list struct{ Volumes json.RawMessage }
	if _, err := p.api(ctx, httpclient.Request{URL: "/volumes", Query: url.Values{"filters": {string(filter)}}}, &list); err != nil {
		return nil, err
	}
	var volumes []localVolume
	if json.Unmarshal(list.Volumes, &volumes) != nil {
		return nil, codesandbox.ErrOutput
	}
	return volumes, nil
}

func (p *Provider) ListVolumes(ctx context.Context, options codesandbox.ListVolumesOptions) ([]codesandbox.VolumeInfo, error) {
	if options.NamePrefix != "" && !nameSyntax.MatchString(options.NamePrefix) {
		return nil, codesandbox.ErrInput
	}
	volumes, err := p.volumes(ctx, false)
	if err != nil {
		return nil, err
	}
	result := make([]codesandbox.VolumeInfo, 0, len(volumes))
	if len(volumes) == 0 {
		return result, nil
	}
	unattached := make(map[string]bool)
	if dangling, err := p.volumes(ctx, true); err == nil {
		for _, volume := range dangling {
			if volume.ownedBy(p.config.Scope) {
				unattached[volume.Name] = true
			}
		}
	} else if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	for _, volume := range volumes {
		attached := !unattached[volume.Name]
		if !volume.ownedBy(p.config.Scope) || !strings.HasPrefix(volume.Name, options.NamePrefix) || options.Attached != nil && attached != *options.Attached {
			continue
		}
		info := codesandbox.VolumeInfo{Name: volume.Name, Attached: attached}
		if created, err := time.Parse(time.RFC3339Nano, volume.CreatedAt); err == nil {
			info.CreatedAt = &created
		}
		if volume.UsageData != nil && volume.UsageData.Size != nil && *volume.UsageData.Size >= 0 {
			info.SizeBytes = volume.UsageData.Size
		}
		result = append(result, info)
	}
	slices.SortFunc(result, func(a, b codesandbox.VolumeInfo) int { return strings.Compare(a.Name, b.Name) })
	return result, nil
}
