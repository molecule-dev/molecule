package e2b

import (
	"context"
	"time"
)

const captureWait = time.Minute

// New requests wait through the transient pause of the named sandbox.
// Already issued requests retain their original result and are never replayed.
func (p *Provider) waitForCapture(ctx context.Context, id string) error {
	active, exists := p.capturing.Load(id)
	if !exists {
		return ctx.Err()
	}
	wait, cancel := context.WithTimeout(ctx, captureWait)
	defer cancel()
	for exists {
		select {
		case <-wait.Done():
			return wait.Err()
		case <-active.(chan struct{}):
		}
		active, exists = p.capturing.Load(id)
	}
	return wait.Err()
}

func (p *Provider) beginCapture(ctx context.Context, id string) (func(), error) {
	wait, cancel := context.WithTimeout(ctx, captureWait)
	defer cancel()
	done := make(chan struct{})
	for {
		if err := wait.Err(); err != nil {
			return nil, err
		}
		if _, loaded := p.capturing.LoadOrStore(id, done); !loaded {
			return func() {
				p.capturing.Delete(id)
				close(done)
			}, nil
		}
		if err := p.waitForCapture(wait, id); err != nil {
			return nil, err
		}
	}
}
