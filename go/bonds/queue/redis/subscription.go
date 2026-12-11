package redis

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/queuewire"
)

var _ queue.Subscriber = (*source)(nil)
var _ queue.Subscriber = (*bullMQSource)(nil)

// Subscribe starts delivery through the shared lease worker until stopped or closed.
func (s *source) Subscribe(parent context.Context, options queue.ReceiveOptions, handler queue.Handler) (queue.Subscription, error) {
	return subscribe(parent, s.provider.lifetime, s, options, handler)
}

func (s *bullMQSource) Subscribe(parent context.Context, options queue.ReceiveOptions, handler queue.Handler) (queue.Subscription, error) {
	if options.Visibility > bullMQMaxVisibility {
		return queue.Subscription{}, errors.New("BullMQ queue: invalid receive options")
	}
	return subscribe(parent, s.provider.lifetime, s, options, handler)
}

func subscribe(parent, lifetime context.Context, source queue.Queue, options queue.ReceiveOptions, handler queue.Handler) (queue.Subscription, error) {
	if lifetime.Err() != nil {
		return queue.Subscription{}, queuewire.ErrClosed
	}
	if options.Limit < 0 || options.Wait < 0 || options.Visibility < 0 {
		return queue.Subscription{}, errors.New("redis queue: invalid receive options")
	}
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(lifetime, cancel)
	worker, err := queue.SubscribePolling(ctx, source, options, handler)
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
		err := <-worker.Done
		if lifetime.Err() != nil {
			// The client can close during settlement before AfterFunc runs.
			cancel()
			err = ctx.Err()
		}
		done <- err
	}()
	return queue.Subscription{Stop: cancel, Done: done}, nil
}
