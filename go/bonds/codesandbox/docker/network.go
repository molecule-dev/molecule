package docker

import (
	"context"
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const bridgeIsolation = "com.docker.network.bridge.enable_icc"

func (p *Provider) networkName() string { return p.config.Scope + "-sandbox-preview" }

func (p *Provider) ownedNetwork(ctx context.Context) error {
	var result struct {
		Name, Driver    string
		Internal        bool
		Labels, Options map[string]string
	}
	if _, err := p.api(ctx, httpclient.Request{URL: "/networks/" + p.networkName()}, &result); err != nil {
		return err
	}
	if result.Name != p.networkName() || result.Driver != "bridge" || !result.Internal ||
		result.Labels[labelScope] != p.config.Scope || result.Options[bridgeIsolation] != "false" {
		return codesandbox.ErrInput
	}
	return nil
}

func (p *Provider) ensurePreviewNetwork(ctx context.Context) error {
	if err := p.ownedNetwork(ctx); !errors.Is(err, codesandbox.ErrNotFound) {
		return err
	}
	body := map[string]any{
		"Name": p.networkName(), "Driver": "bridge", "Internal": true,
		"Labels": map[string]string{labelScope: p.config.Scope}, "Options": map[string]string{bridgeIsolation: "false"},
	}
	_, err := p.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/networks/create", Body: body}, nil)
	if check := p.ownedNetwork(ctx); check != nil {
		return errors.Join(err, check)
	}
	return nil
}

// RemovePreviewNetwork removes this scope's console network once its sandboxes are gone.
func (p *Provider) RemovePreviewNetwork(ctx context.Context) error {
	if err := p.ownedNetwork(ctx); err != nil {
		if errors.Is(err, codesandbox.ErrNotFound) {
			return nil
		}
		return err
	}
	_, err := p.api(ctx, httpclient.Request{Method: http.MethodDelete, URL: "/networks/" + p.networkName()}, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (p *Provider) requireVolume(ctx context.Context, name string) error {
	if !nameSyntax.MatchString(name) {
		return codesandbox.ErrInput
	}
	var result struct {
		Name, Driver string
		Labels       map[string]string
		Options      map[string]string
	}
	if _, err := p.api(ctx, httpclient.Request{URL: "/volumes/" + name}, &result); err != nil {
		return err
	}
	if result.Name != name || result.Driver != "local" || len(result.Options) != 0 || result.Labels[labelScope] != p.config.Scope {
		return codesandbox.ErrNotFound
	}
	return nil
}
