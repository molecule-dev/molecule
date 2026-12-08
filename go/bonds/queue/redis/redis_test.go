package redis_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/redis"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestRedisQueueConfiguration(t *testing.T) {
	const fixture = "go-synthetic-private-redis-credential"
	cfg := redis.Config{URL: "redis://go-user:" + fixture + "@localhost:6379", Prefix: "go-config"}
	encoded, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(encoded), fixture) || strings.Contains(fmt.Sprintf("%+v %#v", cfg, cfg), fixture) {
		t.Fatal("Redis queue configuration exposed its credentials")
	}
}

func TestRedisQueueLive(t *testing.T) {
	url := os.Getenv("REDIS_URL")
	if url == "" {
		t.Skip("REDIS_URL is required for local Redis queue verification")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	config := redis.Config{URL: url, Prefix: "go-queue-" + uuid.New(), Poll: 10 * time.Millisecond}
	first, err := redis.Open(ctx, config)
	if err != nil {
		t.Fatal("could not open isolated Redis provider")
	}
	defer first.Close()
	second, err := redis.Open(ctx, config)
	if err != nil {
		t.Fatal("could not open second isolated Redis provider")
	}
	defer second.Close()
	const name = "go-jobs"
	defer func() {
		cleanupCtx, stop := context.WithTimeout(context.Background(), 3*time.Second)
		defer stop()
		if err := first.Delete(cleanupCtx, name); err != nil {
			t.Error("could not clean up isolated Redis queue")
		}
	}()
	producer, err := first.Create(ctx, name, queue.Options{Visibility: 220 * time.Millisecond, MaxDeliveries: 3})
	if err != nil {
		t.Fatal(err)
	}
	consumer, err := second.Queue(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	if names, err := second.List(ctx); err != nil || !slices.Equal(names, []string{name}) {
		t.Fatalf("queue discovery did not cross provider instances: %v", err)
	}
	message := queue.Message{Body: json.RawMessage(`{"kind":"go-job"}`), DeduplicationID: "go-stable", Delay: 150 * time.Millisecond,
		Attributes: map[string]any{"go-type": "fixture"}}
	id, err := producer.Send(ctx, message)
	if err != nil || id != "go-stable" {
		t.Fatalf("send lost its stable ID: %v", err)
	}
	if duplicate, err := producer.Send(ctx, message); err != nil || duplicate != id {
		t.Fatalf("duplicate send lost its ID: %v", err)
	}
	if size, err := consumer.Size(ctx); err != nil || size != 1 {
		t.Fatalf("delayed or duplicate job changed queue size: %d %v", size, err)
	}
	if items, err := consumer.Receive(ctx, queue.ReceiveOptions{}); err != nil || len(items) != 0 {
		t.Fatalf("delayed job was delivered immediately: %+v %v", items, err)
	}
	type outcome struct {
		items []queue.Delivery
		err   error
	}
	results := make(chan outcome, 2)
	var wg sync.WaitGroup
	for _, source := range []queue.Queue{producer, consumer} {
		wg.Go(func() {
			items, err := source.Receive(ctx, queue.ReceiveOptions{Wait: 210 * time.Millisecond})
			results <- outcome{items, err}
		})
	}
	wg.Wait()
	close(results)
	var leased []queue.Delivery
	for result := range results {
		if result.err != nil {
			t.Fatal(result.err)
		}
		leased = append(leased, result.items...)
	}
	if len(leased) != 1 || leased[0].Message().ID != id || leased[0].Message().Attributes["go-type"] != "fixture" || leased[0].SentAt().IsZero() {
		t.Fatal("concurrent Redis consumers did not lease a single intact message")
	}
	firstDelivery := leased[0]
	redelivery := one(t, ctx, consumer)
	if redelivery.Message().ID != id || firstDelivery.Receipt() == redelivery.Receipt() || redelivery.ReceiveCount() != 2 {
		t.Fatal("expired Redis lease did not rotate its receipt")
	}
	if err := firstDelivery.Ack(ctx); err != nil {
		t.Fatal(err)
	}
	if size, err := consumer.Size(ctx); err != nil || size != 1 {
		t.Fatal("stale Redis receipt removed an active lease")
	}
	if err := redelivery.Nack(ctx); err != nil {
		t.Fatal(err)
	}
	third := one(t, ctx, producer)
	if third.ReceiveCount() != 3 || third.Message().ID != id {
		t.Fatal("explicit Redis NACK did not redeliver the same job")
	}
	if err := third.Ack(ctx); err != nil {
		t.Fatal(err)
	}
	if size, err := producer.Size(ctx); err != nil || size != 0 {
		t.Fatal("ack did not remove the Redis job")
	}
	if err := second.Delete(ctx, name); err != nil {
		t.Fatal(err)
	}
	if _, err := first.Queue(ctx, name); err != nil {
		t.Fatal(err)
	}
	if _, err := producer.Send(ctx, message); err == nil {
		t.Fatal("a deleted handle could write into the next queue generation")
	}
}

func one(t *testing.T, ctx context.Context, source queue.Queue) queue.Delivery {
	t.Helper()
	items, err := source.Receive(ctx, queue.ReceiveOptions{Wait: time.Second})
	if err != nil || len(items) != 1 {
		t.Fatalf("expected one Redis delivery, received %d: %v", len(items), err)
	}
	return items[0]
}
