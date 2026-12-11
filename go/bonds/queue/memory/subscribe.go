package memory

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/queuewire"
	"golang.org/x/sync/errgroup"
)

var _ queue.Subscriber = (*source)(nil)

var errHandlerPanic = errors.New("memory queue: handler panicked")

// Subscribe starts bounded concurrent workers until stopped or the queue is deleted.
func (s *source) Subscribe(ctx context.Context, options queue.ReceiveOptions, handler queue.Handler) (queue.Subscription, error) {
	if handler == nil {
		return queue.Subscription{}, queue.ErrHandler
	}
	if err := ctx.Err(); err != nil {
		return queue.Subscription{}, err
	}
	if options.Limit < 0 || options.Limit > 256 || options.Wait < 0 || options.Visibility < 0 {
		return queue.Subscription{}, errors.New("memory queue: invalid subscription options")
	}
	select {
	case <-s.retired:
		return queue.Subscription{}, queuewire.ErrClosed
	default:
	}
	workers := max(1, options.Limit)
	options.Limit = 1
	if options.Wait == 0 {
		options.Wait = time.Second
	}
	retryWait := s.provider.config.HandlerFailureWait
	if retryWait == 0 {
		retryWait = time.Second
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() {
		defer close(done)
		defer cancel()
		group, work := errgroup.WithContext(ctx)
		group.Go(func() error {
			select {
			case <-s.retired:
				return queuewire.ErrClosed
			case <-work.Done():
				return work.Err()
			}
		})
		for range workers {
			group.Go(func() error { return s.deliver(work, options, handler, retryWait) })
		}
		err := group.Wait()
		if errors.Is(err, queuewire.ErrClosed) {
			err = nil
		}
		done <- err
	}()
	return queue.Subscription{Stop: cancel, Done: done}, nil
}

func (s *source) deliver(ctx context.Context, options queue.ReceiveOptions, handler queue.Handler, retryWait time.Duration) error {
	for ctx.Err() == nil {
		messages, err := s.Receive(ctx, options)
		if err != nil {
			return err
		}
		select {
		case <-s.retired:
			return queuewire.ErrClosed
		default:
		}
		for _, item := range messages {
			settleContext := context.WithoutCancel(ctx)
			if err := ctx.Err(); err != nil {
				return errors.Join(err, item.Nack(settleContext))
			}
			if failure := handle(ctx, handler, item); failure != nil {
				err = item.(*delivery).finish(settleContext, false, retryWait)
			} else {
				err = item.Ack(settleContext)
			}
			if err != nil {
				return err
			}
		}
	}
	return ctx.Err()
}

func handle(ctx context.Context, handler queue.Handler, delivery queue.Delivery) (err error) {
	defer func() {
		if recover() != nil {
			err = errHandlerPanic
		}
	}()
	return handler(ctx, delivery)
}
