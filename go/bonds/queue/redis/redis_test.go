package redis_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	cacheredis "github.com/molecule-dev/molecule/go/bonds/cache/redis"
	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/queue/redis"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestRedisQueueConfiguration(t *testing.T) {
	const fixture = "go-synthetic-private-redis-credential"
	cfg := redis.Config{URL: "redis://go-user:" + fixture + "@localhost:6379", Password: fixture, Prefix: "go-config"}
	encoded, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(encoded), fixture) || strings.Contains(fmt.Sprintf("%+v %#v", cfg, cfg), fixture) {
		t.Fatal("Redis queue configuration exposed its credentials")
	}
	if !reflect.DeepEqual(redis.SecretDefinitions(), cacheredis.SecretDefinitions()) {
		t.Fatal("Redis queue and cache publish different definitions for the same secret")
	}
	t.Setenv("REDIS_URL", "")
	if _, err := redis.Open(t.Context(), redis.Config{Port: 65536}); err == nil || !strings.Contains(err.Error(), "invalid Redis port") {
		t.Fatal("invalid Redis port reached connection setup")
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

func TestRedisQueueLifecycleLive(t *testing.T) {
	address := os.Getenv("REDIS_URL")
	if address == "" {
		t.Skip("REDIS_URL is required for local Redis queue verification")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	config := redis.Config{URL: address, Prefix: "go-queue-" + uuid.New(), Poll: 10 * time.Millisecond}
	producer, err := redis.Open(ctx, config)
	if err != nil {
		t.Fatal("could not open isolated Redis producer")
	}
	defer producer.Close()
	worker, err := redis.Open(ctx, config)
	if err != nil {
		t.Fatal("could not open isolated Redis worker")
	}
	defer worker.Close()
	const name = "go-lifecycle-jobs"
	handle, err := producer.Queue(ctx, name)
	if err != nil {
		t.Fatal("could not create isolated Redis queue")
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Second)
		defer stop()
		if err := producer.Delete(cleanup, name); err != nil {
			t.Error("could not clean up isolated Redis queue")
		}
	}()
	lifecycle, err := nethttp.New(nethttp.Config{})
	if err != nil {
		t.Fatal("could not create lifecycle provider")
	}
	bindings := processlifecycle.NewBindings(nil)
	release, err := worker.RegisterLifecycle(bindings)
	if err != nil {
		t.Fatal("could not register Redis lifecycle hooks")
	}
	defer release()
	if err := bindings.SetProvider(lifecycle); err != nil {
		t.Fatal("could not install lifecycle provider")
	}
	lifecycle.MarkReady()
	checks := lifecycle.IsReady(ctx).Checks
	if len(checks) != 1 || checks[0].Name != "queue" || !checks[0].OK || checks[0].Critical {
		t.Fatal("Redis queue readiness was missing, unhealthy, or critical")
	}
	registry := new(bond.Registry)
	if err := queue.SetProvider(registry, worker); err != nil {
		t.Fatal("could not register isolated Redis worker")
	}
	events := make(chan int, 3)
	subscription, err := queue.Subscribe(ctx, registry, name, queue.ReceiveOptions{Visibility: time.Second}, func(_ context.Context, delivery queue.Delivery) error {
		if delivery.Message().ID != "go-background" {
			return errors.New("unexpected Redis job")
		}
		count := delivery.ReceiveCount()
		events <- count
		if count == 1 {
			return errors.New("retry fixture")
		}
		return nil
	})
	if err != nil {
		t.Fatal("could not start Redis subscription")
	}
	defer subscription.Stop()
	if _, err := handle.Send(ctx, queue.Message{ID: "go-background", Body: json.RawMessage(`{"fixture":true}`)}); err != nil {
		t.Fatal("could not publish to the Redis worker")
	}
	for _, want := range []int{1, 2} {
		select {
		case got := <-events:
			if got != want {
				t.Fatal("Redis worker did not retry with the next delivery count")
			}
		case <-ctx.Done():
			t.Fatal("Redis worker did not receive the fixture")
		}
	}
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		size, err := handle.Size(ctx)
		if err == nil && size == 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("Redis worker did not acknowledge the successful retry")
		case <-tick.C:
		}
	}
	shutdown, err := lifecycle.RunShutdownHooks(ctx, "go-contract")
	if err != nil || len(shutdown.Hooks) != 1 || !shutdown.Hooks[0].OK || shutdown.Hooks[0].Name != "queue" {
		t.Fatal("Redis queue shutdown hook did not run")
	}
	select {
	case err := <-subscription.Done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal("Redis subscription did not stop with its provider")
		}
	case <-ctx.Done():
		t.Fatal("Redis subscription outlived its provider")
	}
	if worker.Ping(ctx) == nil || producer.Ping(ctx) != nil || worker.Close() != nil {
		t.Fatal("Redis shutdown did not close only the selected provider")
	}
}
