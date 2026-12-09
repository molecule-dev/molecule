package redis

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/queuewire"
)

var _ queue.Subscriber = (*source)(nil)

// Subscribe starts delivery through the shared lease worker until stopped or closed.
func (s *source) Subscribe(parent context.Context, options queue.ReceiveOptions, handler queue.Handler) (queue.Subscription, error) {
	if s.provider.lifetime.Err() != nil {
		return queue.Subscription{}, queuewire.ErrClosed
	}
	if options.Limit < 0 || options.Wait < 0 || options.Visibility < 0 {
		return queue.Subscription{}, errors.New("redis queue: invalid receive options")
	}
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(s.provider.lifetime, cancel)
	worker, err := queue.SubscribePolling(ctx, s, options, handler)
	if err != nil {
		stop()
		cancel()
		return queue.Subscription{}, err
	}
	done := make(chan error, 1)
	go func() {
		defer close(done)
		defer cancel()
		defer stop()
		done <- <-worker.Done
	}()
	return queue.Subscription{Stop: cancel, Done: done}, nil
}
