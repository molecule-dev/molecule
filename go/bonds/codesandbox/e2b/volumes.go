package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

type volumeWire struct {
	ID   string `json:"volumeID"`
	Name string `json:"name"`
}

var _ codesandbox.VolumeProvider = (*Provider)(nil)

func (p *Provider) scopedVolume(name string) bool {
	prefix := p.config.Scope + "-"
	return strings.HasPrefix(name, prefix) && len(name) > len(prefix) && segmentPattern.MatchString(name)
}

func (p *Provider) volumes(ctx context.Context) ([]volumeWire, error) {
	reply, err := p.send(ctx, http.MethodGet, "/volumes", nil, nil, nil)
	if err != nil {
		return nil, err
	}
	var volumes []volumeWire
	if json.Unmarshal(reply.Body, &volumes) != nil || volumes == nil {
		return nil, codesandbox.ErrUpstream
	}
	own := make([]volumeWire, 0, len(volumes))
	seen := make(map[string]bool)
	for _, volume := range volumes {
		if !p.scopedVolume(volume.Name) {
			continue
		}
		if !segmentPattern.MatchString(volume.ID) || seen[volume.Name] {
			return nil, codesandbox.ErrUpstream
		}
		seen[volume.Name] = true
		own = append(own, volume)
	}
	return own, nil
}

func (p *Provider) volumeID(ctx context.Context, name string) (string, error) {
	if !p.scopedVolume(name) {
		return "", codesandbox.ErrInput
	}
	volumes, err := p.volumes(ctx)
	if err != nil {
		return "", err
	}
	for _, volume := range volumes {
		if volume.Name == name {
			return volume.ID, nil
		}
	}
	return "", nil
}

// CreateVolume creates a name under the provider's scope and tolerates concurrent creates.
func (p *Provider) CreateVolume(ctx context.Context, name string) error {
	id, err := p.volumeID(ctx, name)
	if err != nil || id != "" {
		return err
	}
	reply, err := p.send(ctx, http.MethodPost, "/volumes", nil, map[string]string{"name": name}, nil)
	if err == nil {
		var created volumeWire
		if json.Unmarshal(reply.Body, &created) == nil && created.Name == name && segmentPattern.MatchString(created.ID) {
			return nil
		}
		err = codesandbox.ErrUpstream
	}
	// An unreadable retry cannot establish that the first request succeeded.
	if id, lookupErr := p.volumeID(ctx, name); lookupErr == nil && id != "" {
		return nil
	}
	return err
}

func (p *Provider) VolumeExists(ctx context.Context, name string) (bool, error) {
	id, err := p.volumeID(ctx, name)
	return id != "", err
}

func (p *Provider) RemoveVolume(ctx context.Context, name string) error {
	id, err := p.volumeID(ctx, name)
	if err != nil || id == "" {
		return err
	}
	_, err = p.send(ctx, http.MethodDelete, "/volumes/"+id, nil, nil, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (p *Provider) ListVolumes(ctx context.Context, options codesandbox.ListVolumesOptions) ([]codesandbox.VolumeInfo, error) {
	volumes, err := p.volumes(ctx)
	if err != nil {
		return nil, err
	}
	attached := make(map[string]bool)
	filter := url.Values{scopeLabel: {p.config.Scope}}
	parameters := url.Values{"metadata": {filter.Encode()}, "limit": {"100"}}
	err = p.visitSandboxRows(ctx, parameters, func(row sandboxWire) error {
		if !segmentPattern.MatchString(row.ID) {
			return codesandbox.ErrUpstream
		}
		for _, mount := range row.Mounts {
			attached[mount.Name] = true
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	result := make([]codesandbox.VolumeInfo, 0, len(volumes))
	for _, volume := range volumes {
		mounted := attached[volume.Name]
		if strings.HasPrefix(volume.Name, options.NamePrefix) && (options.Attached == nil || mounted == *options.Attached) {
			result = append(result, codesandbox.VolumeInfo{Name: volume.Name, Attached: mounted})
		}
	}
	return result, nil
}
