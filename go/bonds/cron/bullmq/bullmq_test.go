package bullmq

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/redis/go-redis/v9"
)

func TestBullMQOptionsRejectMalformedInputs(t *testing.T) {
	for _, input := range []Config{{RedisURL: "https://go-test.invalid"}, {QueueName: "go-invalid:queue"},
		{Timezone: "Earth/Base"}, {Concurrency: 33}} {
		if _, err := New(t.Context(), input); !errors.Is(err, ErrConfig) {
			t.Fatalf("expected invalid configuration: %v", err)
		}
	}
	if err := invoke(t.Context(), func(context.Context) error { panic("go-fixture-panic") }); err == nil || strings.Contains(err.Error(), "go-fixture") {
		t.Fatal("job panic was not handled without exposing its contents")
	}
}

func TestBullMQRedisLive(t *testing.T) {
	directory, endpoint := os.Getenv("MOLECULE_TEST_BULLMQ_NODE_DIR"), os.Getenv("MOLECULE_TEST_BULLMQ_REDIS_URL")
	if directory == "" || endpoint == "" {
		t.Skip("BullMQ node directory and Redis URL are not configured")
	}
	redisOptions, err := redis.ParseURL(endpoint)
	if err != nil {
		t.Fatal("invalid configured BullMQ test Redis URL")
	}
	client := redis.NewClient(redisOptions)
	defer client.Close()
	prefix := "go-bullmq-" + uuid.NewString()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		keys := client.Scan(ctx, 0, prefix+":*", 100).Iterator()
		for keys.Next(ctx) {
			if key := keys.Val(); strings.HasPrefix(key, prefix+":") {
				_ = client.Del(ctx, key).Err()
			}
		}
	}()
	conf := Config{RedisURL: endpoint, QueueName: "go-cron-fixture", Prefix: prefix, NodeDir: directory, HandlerTimeout: 5 * time.Second}
	provider, err := New(t.Context(), conf)
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close(t.Context())
	var count atomic.Int32
	fn := func(context.Context) error {
		count.Add(1)
		return nil
	}
	const name = "go-periodic"
	id, err := provider.Schedule(t.Context(), name, "*/1 * * * * *", fn, cron.Options{RunOnInit: true})
	if err != nil || id != name || count.Load() < 1 {
		t.Fatalf("BullMQ initial execution failed: %v", err)
	}
	wait := func(current int32) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		ticker := time.NewTicker(30 * time.Millisecond)
		defer ticker.Stop()
		for count.Load() <= current {
			select {
			case <-ticker.C:
			case <-ctx.Done():
				t.Fatal("BullMQ live scheduler produced no new Redis tick")
			}
		}
	}
	wait(1)
	if err := provider.Pause(id); err != nil {
		t.Fatal(err)
	}
	key := prefix + ":go-cron-fixture:cron-paused:" + id
	if flag, err := client.Get(t.Context(), key).Result(); err != nil || flag != "1" {
		t.Fatal("pause was not visible in Redis")
	}
	time.Sleep(150 * time.Millisecond)
	paused := count.Load()
	time.Sleep(1200 * time.Millisecond)
	if count.Load() != paused || provider.List()[0].Status != cron.Paused {
		t.Fatal("paused Redis schedule continued executing")
	}
	if err := provider.RunNow(t.Context(), id); err != nil || count.Load() != paused+1 {
		t.Fatalf("manual execution should run synchronously while paused: %v", err)
	}
	if err := provider.Resume(id); err != nil {
		t.Fatal(err)
	}
	wait(paused + 1)
	if err := provider.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	restarted, err := New(t.Context(), conf)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close(t.Context())
	if len(restarted.List()) != 0 {
		t.Fatal("handler registry persisted beyond its Go process")
	}
	if err := restarted.Cancel(id); err != nil {
		t.Fatalf("persisted scheduler could not be removed after restart: %v", err)
	}
	if err := restarted.Cancel(id); !errors.Is(err, cron.ErrNotFound) {
		t.Fatalf("deleted scheduler was found again: %v", err)
	}
}
