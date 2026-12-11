package e2b

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

var _ codesandbox.ReadOnlyProvider = (*Provider)(nil)

type passiveReader struct {
	provider *Provider
	id       string
}

func (p *Provider) passiveHandle(ctx context.Context, id string) (*handle, error) {
	wire, err := p.lookup(ctx, id)
	if err != nil {
		return nil, err
	}
	if wire.State != "running" || wire.Lifecycle == nil || wire.Lifecycle.AutoResume == nil || *wire.Lifecycle.AutoResume || wire.GuestToken == "" {
		return nil, nil
	}
	return p.handle(wire)
}

func (p *Provider) ReadOnly(ctx context.Context, id string) (codesandbox.FileReader, error) {
	p.snapshots.RLock()
	defer p.snapshots.RUnlock()
	handle, err := p.passiveHandle(ctx, id)
	if err != nil || handle == nil {
		return nil, err
	}
	return &passiveReader{provider: p, id: id}, nil
}

func (r *passiveReader) ReadFile(ctx context.Context, name string) ([]byte, error) {
	if !validPath(name) {
		return nil, codesandbox.ErrInput
	}
	r.provider.snapshots.RLock()
	defer r.provider.snapshots.RUnlock()
	handle, err := r.provider.passiveHandle(ctx, r.id)
	if err != nil {
		return nil, err
	}
	if handle == nil {
		return nil, codesandbox.ErrUnsupported
	}
	return handle.ReadFile(ctx, name)
}
