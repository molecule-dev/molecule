package rabbitmq

import (
	"context"
	"errors"
	"sync"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"github.com/molecule-dev/molecule/go/core/queue"
)

var _ queue.Subscriber = (*handle)(nil)

type consumer struct {
	channel   *amqp.Channel
	messages  <-chan amqp.Delivery
	closed    <-chan *amqp.Error
	cancelled <-chan string
}

// Subscribe starts a broker-driven consumer with bounded in-flight messages.
// A disconnected consumer reattaches without ever reusing old delivery tags.
func (h *handle) Subscribe(parent context.Context, options queue.ReceiveOptions, handler queue.Handler) (queue.Subscription, error) {
	if handler == nil {
		return queue.Subscription{}, queue.ErrHandler
	}
	if options.Limit < 0 || options.Limit > 100 || options.Wait < 0 || options.Visibility < 0 {
		return queue.Subscription{}, errors.New("rabbitmq: invalid receive options")
	}
	limit := options.Limit
	if limit == 0 {
		limit = max(1, h.provider.config.Prefetch)
	}
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(h.provider.ctx, cancel)
	first, err := h.attach(ctx, limit)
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
		done <- h.consume(ctx, limit, handler, first)
	}()
	return queue.Subscription{Stop: cancel, Done: done}, nil
}

func (h *handle) attach(ctx context.Context, limit int) (*consumer, error) {
	channel, err := h.provider.channel(ctx)
	if err != nil {
		return nil, err
	}
	closed := channel.NotifyClose(make(chan *amqp.Error, 1))
	cancelled := channel.NotifyCancel(make(chan string, 1))
	if err := channel.Qos(limit, 0, false); err != nil {
		_ = channel.Close()
		return nil, err
	}
	messages, err := channel.Consume(h.name, "", false, false, false, false, nil)
	if err != nil {
		_ = channel.Close()
		return nil, err
	}
	return &consumer{channel: channel, messages: messages, closed: closed, cancelled: cancelled}, nil
}

func (h *handle) consume(ctx context.Context, limit int, handler queue.Handler, active *consumer) error {
	delay := time.Second
	for {
		if active != nil {
			active.run(ctx, limit, handler)
			delay = time.Second
		}
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		}
		var err error
		active, err = h.attach(ctx, limit)
		var brokerError *amqp.Error
		if errors.As(err, &brokerError) && (brokerError.Code == amqp.NotFound || brokerError.Code == amqp.AccessRefused) {
			return err
		}
		delay = min(delay*2, 30*time.Second)
	}
}

func (c *consumer) run(parent context.Context, limit int, handler queue.Handler) {
	ctx, cancel := context.WithCancel(parent)
	failed := make(chan struct{}, 1)
	var workers sync.WaitGroup
	for range limit {
		workers.Go(func() { c.work(ctx, handler, failed) })
	}
	select {
	case <-ctx.Done():
	case <-c.closed:
	case <-c.cancelled:
	case <-failed:
	}
	cancel()
	workers.Wait()
	_ = c.channel.Close() // Return unused prefetched messages to the broker.
}

func (c *consumer) work(ctx context.Context, handler queue.Handler, failed chan<- struct{}) {
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case message, ok := <-c.messages:
			if ok && ctx.Err() == nil {
				delivery := &delivery{value: message}
				success := handleMessage(ctx, handler, delivery)
				// A handler that finished during Stop may still settle on this channel.
				settlement := context.WithoutCancel(ctx)
				if delivery.finish(settlement, success, !message.Redelivered) == nil {
					continue
				}
			}
			select {
			case failed <- struct{}{}:
			default:
			}
			return
		}
	}
}

func handleMessage(ctx context.Context, handler queue.Handler, message queue.Delivery) (success bool) {
	defer func() {
		if recover() != nil {
			success = false
		}
	}()
	return handler(ctx, message) == nil
}
