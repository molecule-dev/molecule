package memory_test

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestMemoryFIFOAndDeadLetter(t *testing.T) {
	provider := new(memory.Provider)
	defer provider.Close()
	ctx := t.Context()
	source, err := provider.Create(ctx, "go-orders", queue.Options{FIFO: true, Visibility: 35 * time.Millisecond, MaxDeliveries: 2, DeadLetter: "go-order-errors"})
	if err != nil {
		t.Fatal(err)
	}
	payload := queue.Message{Body: json.RawMessage(`{"kind":"go-original"}`), GroupID: "go-a", DeduplicationID: "go-first-key", Delay: 60 * time.Millisecond,
		Attributes: map[string]any{"data": map[string]any{"mutable": false}}}
	first, err := source.Send(ctx, payload)
	if err != nil {
		t.Fatal(err)
	}
	payload.Body[9] = '?'
	payload.Attributes["data"].(map[string]any)["mutable"] = true
	if duplicate, err := source.Send(ctx, queue.Message{Body: json.RawMessage(`"go-duplicate"`), GroupID: "go-a", DeduplicationID: "go-first-key"}); err != nil || duplicate != first {
		t.Fatal("FIFO deduplication produced a second message")
	}
	other, err := source.SendBatch(ctx, []queue.Message{
		{Body: json.RawMessage(`"go-blocked"`), GroupID: "go-a"}, {Body: json.RawMessage(`"go-ready"`), GroupID: "go-b"},
	})
	if err != nil || len(other) != 2 {
		t.Fatal("batch message creation failed")
	}
	ready := one(t, source, queue.ReceiveOptions{})
	if ready.Message().ID != other[1] || !ready.SentAt().Before(time.Now()) {
		t.Fatal("FIFO allowed a blocked companion to overtake or prevented an independent group")
	}
	if err := ready.Ack(ctx); err != nil {
		t.Fatal(err)
	}
	original := one(t, source, queue.ReceiveOptions{Wait: time.Second})
	data := original.Message()
	if data.ID != first || string(data.Body) != `{"kind":"go-original"}` || data.Attributes["data"].(map[string]any)["mutable"] != false {
		t.Fatal("delivery did not preserve the stored snapshot")
	}
	data.Attributes["data"].(map[string]any)["mutable"] = true
	if original.Message().Attributes["data"].(map[string]any)["mutable"] != false {
		t.Fatal("delivery exposed mutable metadata")
	}
	redelivery := one(t, source, queue.ReceiveOptions{Wait: time.Second})
	if redelivery.Message().ID != first || redelivery.Receipt() == original.Receipt() || redelivery.ReceiveCount() != 2 {
		t.Fatal("visibility timeout failed to issue a fresh receipt")
	}
	if err := original.Ack(ctx); err != nil {
		t.Fatal(err)
	}
	if size, err := source.Size(ctx); err != nil || size != 2 {
		t.Fatal("stale receipt removed a leased message")
	}
	if err := redelivery.Nack(ctx); err != nil {
		t.Fatal(err)
	}
	blocked := one(t, source, queue.ReceiveOptions{Wait: time.Second})
	if blocked.Message().ID != other[0] {
		t.Fatal("dead-lettering did not release its FIFO group")
	}
	dlq, err := provider.Queue(ctx, "go-order-errors")
	if err != nil {
		t.Fatal(err)
	}
	dead := one(t, dlq, queue.ReceiveOptions{})
	if dead.Message().ID != first || dead.ReceiveCount() != 1 {
		t.Fatal("dead-letter delivery lost its message identity or attempt reset")
	}
	if queues, err := provider.List(ctx); err != nil || !slices.Equal(queues, []string{"go-order-errors", "go-orders"}) {
		t.Fatalf("queue discovery failed: %v", err)
	}
}

func TestMemoryLifecycle(t *testing.T) {
	provider := new(memory.Provider)
	ctx := t.Context()
	defer provider.Close()
	source, err := provider.Create(ctx, "go-events", queue.Options{Retention: 30 * time.Millisecond, MaxBytes: 32})
	if err != nil {
		t.Fatal(err)
	}
	ids, err := source.SendBatch(ctx, []queue.Message{{Body: json.RawMessage(`"go-delayed"`), Delay: time.Second}, {Body: json.RawMessage(`invalid`)}})
	var partial *queue.BatchError
	if !errors.As(err, &partial) || len(ids) != 1 || partial.Confirmed != 1 {
		t.Fatal("incomplete queue batch lost the confirmed prefix")
	}
	timer := time.NewTimer(45 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if deliveries, err := source.Receive(ctx, queue.ReceiveOptions{}); err != nil || len(deliveries) != 0 {
		t.Fatal("an expired message was delivered")
	}
	results := make(chan error, 1)
	go func() {
		deliveries, err := source.Receive(ctx, queue.ReceiveOptions{Wait: time.Second})
		if err == nil && len(deliveries) != 0 {
			err = errors.New("deleted queue returned messages")
		}
		results <- err
	}()
	if err := provider.Delete(ctx, "go-events"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-results:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(750 * time.Millisecond):
		t.Fatal("deleting the queue did not release a long poll")
	}
	if _, err := source.Send(ctx, queue.Message{Body: json.RawMessage(`"go-closed"`)}); err == nil {
		t.Fatal("deleted queue handle was able to recreate its state")
	}
}

func TestMemoryPushSubscriptionConcurrencyAndRetirement(t *testing.T) {
	provider := new(memory.Provider)
	t.Cleanup(func() { _ = provider.Close() })
	registry := new(bond.Registry)
	if err := queue.SetProvider(registry, provider); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	const name = "go-subscription-workers"
	source, err := provider.Queue(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{}, 3)
	release := make(chan struct{})
	subscription, err := queue.Subscribe(ctx, registry, name, queue.ReceiveOptions{Limit: 2}, func(ctx context.Context, _ queue.Delivery) error {
		started <- struct{}{}
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer subscription.Stop()
	for range 3 {
		if _, err := source.Send(ctx, queue.Message{Body: json.RawMessage(`"go-work"`)}); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("subscription did not run the configured workers concurrently")
		}
	}
	select {
	case <-started:
		t.Fatal("subscription used more workers than configured")
	default:
	}
	close(release)
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("a completed handler did not release a worker")
	}
	if err := provider.Delete(ctx, name); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-subscription.Done:
		if err != nil {
			t.Fatal("deleted queue did not retire subscribers normally")
		}
	case <-ctx.Done():
		t.Fatal("deleting the queue left its subscription active")
	}
	if _, err := source.(queue.Subscriber).Subscribe(ctx, queue.ReceiveOptions{}, func(context.Context, queue.Delivery) error { return nil }); err == nil {
		t.Fatal("a retired handle accepted a new subscriber")
	}
}

func TestMemoryPushHandlerFailureAndExplicitNackHaveIndependentDelays(t *testing.T) {
	const delay = 60 * time.Millisecond
	provider, err := memory.New(memory.Config{Visibility: time.Second, HandlerFailureWait: delay, MaxDeliveries: 4})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	source, err := provider.Queue(ctx, "go-subscription-delays")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := source.Send(ctx, queue.Message{Body: json.RawMessage(`"go-worker-retry"`)}); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	seen := make(chan time.Time, 3)
	nackedImmediately := make(chan bool, 1)
	sub, err := source.(queue.Subscriber).Subscribe(ctx, queue.ReceiveOptions{}, func(ctx context.Context, delivery queue.Delivery) error {
		switch calls.Add(1) {
		case 1:
			seen <- time.Now()
			return errors.New("go-fixture-retry")
		case 2:
			seen <- time.Now()
			panic("go-fixture-panic")
		case 3:
			seen <- time.Now()
			if err := delivery.Nack(ctx); err != nil {
				nackedImmediately <- false
				return err
			}
			messages, err := source.Receive(ctx, queue.ReceiveOptions{})
			nackedImmediately <- err == nil && len(messages) == 1 && messages[0].ReceiveCount() == 4 && messages[0].Ack(ctx) == nil
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Stop()
	var times [3]time.Time
	for i := range times {
		select {
		case times[i] = <-seen:
		case <-ctx.Done():
			t.Fatal("subscriber did not redeliver the message")
		}
	}
	if times[1].Sub(times[0]) < delay || times[2].Sub(times[1]) < delay {
		t.Fatal("handler failures did not leave independent retry windows")
	}
	select {
	case immediate := <-nackedImmediately:
		if !immediate {
			t.Fatal("explicit Nack inherited the unplanned handler failure delay")
		}
	case <-ctx.Done():
		t.Fatal("subscriber did not settle the explicit retry")
	}
	sub.Stop()
	if err := <-sub.Done; !errors.Is(err, context.Canceled) {
		t.Fatal("stop did not cancel this subscription")
	}
	if size, err := source.Size(ctx); err != nil || size != 0 {
		t.Fatal("successful processing did not acknowledge the delivery")
	}
}

func one(t *testing.T, source queue.Queue, options queue.ReceiveOptions) queue.Delivery {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	items, err := source.Receive(ctx, options)
	if err != nil || len(items) != 1 {
		t.Fatalf("expected one queue delivery, received %d: %v", len(items), err)
	}
	return items[0]
}
