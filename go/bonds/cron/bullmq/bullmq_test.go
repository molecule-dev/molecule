package bullmq

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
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
		{Timezone: "Earth/Base"}, {Concurrency: 33}, {TLS: &TLSOptions{RootCAPEM: []byte("go-invalid")}},
		{TLS: &TLSOptions{ClientKeyPEM: []byte("go-unpaired")}}} {
		if _, err := New(t.Context(), input); !errors.Is(err, ErrConfig) {
			t.Fatalf("expected invalid configuration: %v", err)
		}
	}
	if err := invoke(t.Context(), func(context.Context) error { panic("go-fixture-panic") }); err == nil || strings.Contains(err.Error(), "go-fixture") {
		t.Fatal("job panic was not handled without exposing its contents")
	}
}

func TestBullMQRedisConnectionOptions(t *testing.T) {
	fallback := &RedisConnectionOptions{
		Host: "::1", Port: 6381, Database: new(6), Username: "go-fallback-user", Password: "go:fixture@scope#only",
	}
	for _, example := range []struct {
		raw, scheme, host, port, database, username, password string
	}{
		{"", "redis", "::1", "6381", "/6", fallback.Username, fallback.Password},
		{"rediss://go-url-user@redis.example.test", "rediss", "redis.example.test", "6381", "/6", "go-url-user", fallback.Password},
		{"redis://go-url-user:go-url-value@redis.example.test:6380/0", "redis", "redis.example.test", "6380", "/0", "go-url-user", "go-url-value"},
	} {
		address, err := resolveRedisURL(example.raw, fallback)
		if err != nil {
			t.Fatal("a valid Redis connection was rejected")
		}
		parsed, err := url.Parse(address)
		if err != nil || parsed.Scheme != example.scheme || parsed.Hostname() != example.host ||
			parsed.Port() != example.port || parsed.Path != example.database || parsed.User == nil || parsed.User.Username() != example.username {
			t.Fatal("Redis connection settings did not preserve URL precedence")
		}
		if value, present := parsed.User.Password(); !present || value != example.password {
			t.Fatal("Redis credentials were dropped or double encoded")
		}
	}
	for _, invalid := range []*RedisConnectionOptions{{Host: "user@redis.example.test"}, {Database: new(-1)}} {
		if _, err := resolveRedisURL("", invalid); !errors.Is(err, ErrConfig) {
			t.Fatal("invalid discrete connection settings were accepted")
		}
	}
	serialized, err := json.Marshal(fallback)
	if err != nil || strings.Contains(string(serialized), fallback.Password) || strings.Contains(fmt.Sprintf("%#v", fallback), fallback.Password) {
		t.Fatal("connection settings exposed credential material")
	}
}

func TestBullMQReportsSanitizedConnectionFailure(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_BULLMQ_NODE_DIR")
	if directory == "" {
		t.Skip("requires the pinned BullMQ runtime")
	}
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal("could not start the isolated Redis transport fixture")
	}
	defer listener.Close()
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			_ = connection.Close()
		}
	}()
	const credential = "go-redis-setup-fixture"
	errorsSeen := make(chan error, 1)
	_, err = New(t.Context(), Config{RedisURL: "redis://go-test:" + credential + "@" + listener.Addr().String(),
		NodeDir: directory, QueueName: "go-cron-diagnostic", RequestTimeout: 3 * time.Second, OnError: func(err error) {
			select {
			case errorsSeen <- err:
			default:
			}
		}})
	if err == nil || strings.Contains(err.Error(), credential) {
		t.Fatal("unavailable Redis accepted startup or exposed its settings")
	}
	select {
	case observed := <-errorsSeen:
		if observed.Error() != "bullmq cron: Redis connection is unavailable" {
			t.Fatal("the error callback received a diagnostic outside the documented Redis error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the BullMQ worker did not report its Redis connection problem")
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
	defer removeRedisPrefix(client, prefix)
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
	finite, err := restarted.Schedule(t.Context(), "go-finite", "0 0 1 1 *", fn, cron.Options{RunOnInit: true, MaxRuns: 2})
	if err != nil {
		t.Fatal("could not schedule the limited-run fixture")
	}
	jobs, err := restarted.ListContext(t.Context())
	if err != nil || len(jobs) != 1 || jobs[0].ID != finite || jobs[0].NextRun.IsZero() {
		t.Fatal("the limited-run fixture did not advertise its next execution")
	}
	if err := restarted.RunNow(t.Context(), finite); err != nil {
		t.Fatal("could not complete the limited-run fixture")
	}
	jobs, err = restarted.ListContext(t.Context())
	if err != nil || len(jobs) != 1 || jobs[0].Status != cron.Completed || jobs[0].RunCount != 2 || !jobs[0].NextRun.IsZero() {
		t.Fatal("a completed scheduler still advertised a future execution")
	}
	if err := restarted.Cancel(finite); err != nil {
		t.Fatal("could not remove the limited-run fixture")
	}
	const privateFailure = "go-private-handler-failure"
	var failures atomic.Int32
	failureID, err := restarted.Schedule(t.Context(), "go-failed-worker", "*/1 * * * * *", func(context.Context) error {
		failures.Add(1)
		return errors.New(privateFailure)
	}, cron.Options{})
	if err != nil {
		t.Fatal("could not schedule the Redis failure fixture")
	}
	defer restarted.Cancel(failureID)
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	base := prefix + ":go-cron-fixture:"
	for {
		failed, err := client.ZRange(ctx, base+"failed", 0, -1).Result()
		if err != nil {
			t.Fatal("could not read the isolated Redis failure state")
		}
		if len(failed) >= 2 && failures.Load() >= 2 {
			for _, job := range failed {
				reason, err := client.HGet(ctx, base+job, "failedReason").Result()
				if err != nil || reason != "The scheduled cron handler failed." {
					t.Fatal("BullMQ exposed handler details or lost the published failure message")
				}
			}
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("a scheduled failure did not reach Redis or prevented future ticks")
		case <-ticker.C:
		}
	}
}

func TestBullMQCloseDrainsRedisHandler(t *testing.T) {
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
	prefix := "go-bullmq-drain-" + uuid.NewString()
	defer removeRedisPrefix(client, prefix)
	const queueName = "go-close-drain"
	provider, err := New(t.Context(), Config{RedisURL: endpoint, QueueName: queueName, Prefix: prefix, NodeDir: directory})
	if err != nil {
		t.Fatal(err)
	}
	started, release := make(chan struct{}, 1), make(chan struct{})
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer func() {
		cancel()
		shutdown, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = provider.Close(shutdown)
	}()
	_, err = provider.Schedule(ctx, "go-in-flight", "*/1 * * * * *", func(jobCtx context.Context) error {
		started <- struct{}{}
		select {
		case <-release:
			return jobCtx.Err()
		case <-ctx.Done():
			return ctx.Err()
		case <-jobCtx.Done():
			return jobCtx.Err()
		}
	}, cron.Options{MaxRuns: 1})
	if err != nil {
		t.Fatal("could not schedule the worker drain fixture")
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("BullMQ did not start the worker drain fixture")
	}
	closed := make(chan error, 1)
	go func() { closed <- provider.Close(ctx) }()
	select {
	case <-closed:
		t.Fatal("BullMQ closed before its running handler could finish")
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal("BullMQ did not drain its running handler")
		}
	case <-ctx.Done():
		t.Fatal("BullMQ did not finish closing after the handler returned")
	}
	base := prefix + ":" + queueName + ":"
	completed, doneErr := client.ZCard(ctx, base+"completed").Result()
	failed, failErr := client.ZCard(ctx, base+"failed").Result()
	if doneErr != nil || failErr != nil || completed != 1 || failed != 0 {
		t.Fatal("Redis did not record a successful result from the drained handler")
	}
}
