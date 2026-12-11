package sqs

import (
	"context"
	"log/slog"
	"time"

	"github.com/molecule-dev/molecule/go/core/queue"
)

// Subscribe polls with SQS long polling and acknowledges successful work.
// Failed work retains its visibility lease so SQS controls retries and redrive.
func (h *handle) Subscribe(ctx context.Context, options queue.ReceiveOptions, handler queue.Handler) (queue.Subscription, error) {
	if handler == nil {
		return queue.Subscription{}, queue.ErrHandler
	}
	if options.Wait == 0 {
		options.Wait = 20 * time.Second
	}
	if options.Limit == 0 {
		options.Limit = 10
	}
	if _, _, _, err := receiveOptions(options); err != nil {
		return queue.Subscription{}, err
	}
	ctx, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() {
		defer close(done)
		defer stop()
		h.poll(ctx, options, handler)
		done <- ctx.Err()
	}()
	return queue.Subscription{Stop: stop, Done: done}, nil
}

func (h *handle) poll(ctx context.Context, options queue.ReceiveOptions, handler queue.Handler) {
	for ctx.Err() == nil {
		messages, err := h.Receive(ctx, options)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			slog.WarnContext(ctx, "SQS subscriber poll failed")
			timer := time.NewTimer(5 * time.Second)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				continue
			}
		}
		for _, message := range messages {
			if ctx.Err() != nil {
				return
			}
			if err := handler(ctx, message); err != nil {
				slog.WarnContext(ctx, "SQS subscriber handler failed")
				continue
			}
			settlement, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			err := message.Ack(settlement)
			cancel()
			if err != nil {
				slog.WarnContext(ctx, "SQS subscriber acknowledgement failed")
			}
		}
	}
}
