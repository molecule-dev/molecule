package queue_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type queueSource struct{ queue.Source }

type singleQueue struct{ handle queue.Queue }

func (p singleQueue) Queue(context.Context, string) (queue.Queue, error) { return p.handle, nil }

type transientPoll struct {
	queue.Queue
	failed bool
}

func (p *transientPoll) Receive(ctx context.Context, options queue.ReceiveOptions) ([]queue.Delivery, error) {
	if !p.failed {
		p.failed = true
		return nil, errors.New("go-transient-poll-failure")
	}
	return p.Queue.Receive(ctx, options)
}

func TestQueueRegistrySubscriptionAndSettlement(t *testing.T) {
	var registry, unrelated bond.Registry
	const name = "go-core-subscription"
	if _, err := queue.OpenQueue(t.Context(), &registry, name); !errors.Is(err, queue.ErrUnbonded) {
		t.Fatalf("missing queue configuration returned the wrong error: %v", err)
	}
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { provider.Close() })
	if err := queue.SetProvider(&registry, queueSource{provider}); err != nil || !queue.HasProvider(&registry) || queue.HasProvider(&unrelated) {
		t.Fatalf("queue configuration did not stay application-scoped: %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	handle, err := queue.OpenQueue(ctx, &registry, name)
	if err != nil || handle.Name() != name {
		t.Fatalf("queue source did not return the requested handle: %v", err)
	}
	const body = `{"work":"go-subscription-fixture"}`
	id, err := queue.Send(ctx, &registry, name, queue.Message{Body: []byte(body)})
	if err != nil || id == "" {
		t.Fatalf("queue send did not confirm the message: %v", err)
	}
	deliveries, err := queue.Receive(ctx, &registry, name, queue.ReceiveOptions{Limit: 1})
	if err != nil || len(deliveries) != 1 || deliveries[0].Message().ID != id || string(deliveries[0].Message().Body) != body {
		t.Fatalf("queue receive did not return the matching leased message: %v", err)
	}
	if err := deliveries[0].Nack(ctx); err != nil {
		t.Fatal("could not release the initial test lease")
	}
	checkStopped := func(subscription queue.Subscription) {
		t.Helper()
		defer subscription.Stop()
		select {
		case err := <-subscription.Done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("subscription did not return its cancellation result: %v", err)
			}
		case <-ctx.Done():
			t.Fatal("subscription did not complete before its deadline")
		}
	}
	consume, stop := context.WithCancel(ctx)
	defer stop()
	attempts := 0
	subscription, err := queue.Subscribe(consume, &registry, name, queue.ReceiveOptions{}, func(ctx context.Context, delivery queue.Delivery) error {
		attempts++
		if attempts == 1 {
			return errors.New("go-fixture-retry")
		}
		if delivery.Message().ID != id || delivery.ReceiveCount() < 2 {
			return errors.New("go-fixture-invalid-redelivery")
		}
		if err := delivery.Ack(ctx); err != nil {
			return err
		}
		stop()
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	checkStopped(subscription)
	if attempts != 2 {
		t.Fatal("subscription did not keep running after a retriable handler failure")
	}
	if size, err := handle.Size(ctx); err != nil || size != 0 {
		t.Fatalf("an explicitly settled delivery remained queued: %v", err)
	}
	if _, err := queue.Send(ctx, &registry, name, queue.Message{Body: []byte(body)}); err != nil {
		t.Fatal(err)
	}
	if err := queue.SetProvider(&registry, singleQueue{handle: &transientPoll{Queue: handle}}); err != nil {
		t.Fatal(err)
	}
	consume, stop = context.WithCancel(ctx)
	defer stop()
	subscription, err = queue.Subscribe(consume, &registry, name, queue.ReceiveOptions{}, func(context.Context, queue.Delivery) error {
		stop()
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	checkStopped(subscription)
	if size, err := handle.Size(ctx); err != nil || size != 0 {
		t.Fatalf("successful work was redeliverable after stopping its subscription: %v", err)
	}
}
