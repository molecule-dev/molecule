package bullmq

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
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

type stubAck struct {
	tick string
	ok   bool
}

type stubBridge struct {
	mu          sync.Mutex
	schedulers  map[string]map[string]any
	paused      map[string]bool
	nextRunMs   int64
	failNextOp  string
	closeCalled bool
	listChunks  int
	acks        chan stubAck
}

func newStubBridge() *stubBridge {
	return &stubBridge{
		schedulers: make(map[string]map[string]any),
		paused:     make(map[string]bool),
		nextRunMs:  time.Date(2027, 1, 1, 8, 0, 0, 0, time.UTC).UnixMilli(),
		acks:       make(chan stubAck, 32),
	}
}

func (s *stubBridge) Invoke(_ context.Context, fields map[string]any) (response, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	op, _ := fields["op"].(string)
	if s.failNextOp != "" && s.failNextOp == op {
		s.failNextOp = ""
		return response{OK: false}, nil
	}
	switch op {
	case "schedule":
		name := fields["name"].(string)
		s.schedulers[name] = fields["repeat"].(map[string]any)
		return response{OK: true, Result: cronResult{Paused: s.paused[name]}}, nil
	case "cancel":
		name := fields["name"].(string)
		_, existed := s.schedulers[name]
		if existed {
			delete(s.schedulers, name)
			delete(s.paused, name)
		}
		return response{OK: true, Result: cronResult{Removed: existed}}, nil
	case "pause":
		name := fields["name"].(string)
		s.paused[name] = true
		return response{OK: true}, nil
	case "resume":
		name := fields["name"].(string)
		delete(s.paused, name)
		return response{OK: true}, nil
	case "list":
		s.listChunks++
		names := fields["names"].([]string)
		var out cronResult
		for _, name := range names {
			isPaused := s.paused[name]
			next := s.nextRunMs
			if isPaused {
				next = 0
			}
			out.Jobs = append(out.Jobs, struct {
				Paused bool  `json:"paused"`
				Next   int64 `json:"next"`
			}{Paused: isPaused, Next: next})
		}
		return response{OK: true, Result: out}, nil
	case "close":
		s.closeCalled = true
		return response{OK: true}, nil
	default:
		return response{OK: false}, nil
	}
}

func (s *stubBridge) Write(_ context.Context, value any) error {
	payload, _ := value.(map[string]any)
	tick, _ := payload["ack"].(string)
	ok, _ := payload["ok"].(bool)
	s.acks <- stubAck{tick: tick, ok: ok}
	return nil
}

func newStubProvider(t *testing.T, onError func(error)) (*Provider, *stubBridge) {
	t.Helper()
	life, stop := context.WithCancel(context.Background())
	stub := newStubBridge()
	p := &Provider{
		remote:         stub,
		life:           life,
		stop:           stop,
		zone:           "UTC",
		requestTimeout: 2 * time.Second,
		handlerTimeout: 2 * time.Second,
		jobs:           make(map[string]*registered),
	}
	if onError != nil {
		p.connectionErrors = make(chan error, 3)
		go p.watchConnectionErrors(onError)
	}
	t.Cleanup(func() { _ = p.Close(context.Background()) })
	return p, stub
}

func TestBullMQProviderContract(t *testing.T) {
	ctx := t.Context()
	reported := make(chan error, 8)
	var panicOnce atomic.Bool
	p, stub := newStubProvider(t, func(err error) {
		if panicOnce.CompareAndSwap(false, true) {
			panic("caller callback panic must not crash watcher")
		}
		reported <- err
	})

	// Core cron bond registration & Schedule input validation.
	registry := new(bond.Registry)
	if err := cron.SetProvider(registry, p); err != nil || !cron.HasProvider(registry) {
		t.Fatalf("cron.SetProvider failed: %v", err)
	}
	start := time.Date(2027, 1, 2, 0, 0, 0, 0, time.UTC)
	end := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, bad := range []struct {
		name, expr string
		fn         func(context.Context) error
		opts       cron.Options
	}{
		{"invalid:name", "* * * * *", func(context.Context) error { return nil }, cron.Options{}},
		{"valid-name", "", func(context.Context) error { return nil }, cron.Options{}},
		{"valid-name", "* * * * *", nil, cron.Options{}},
		{"valid-name", "* * * * *", func(context.Context) error { return nil }, cron.Options{MaxRuns: -1}},
		{"valid-name", "* * * * *", func(context.Context) error { return nil }, cron.Options{Timezone: "Mars/Olympus"}},
		{"valid-name", "* * * * *", func(context.Context) error { return nil }, cron.Options{Start: start, End: end}},
	} {
		if _, err := p.Schedule(ctx, bad.name, bad.expr, bad.fn, bad.opts); !errors.Is(err, ErrConfig) {
			t.Fatalf("Schedule(%q, %q) = %v, want ErrConfig", bad.name, bad.expr, err)
		}
	}

	// Schedule rollback on bridge failure leaves no stale local entry.
	stub.failNextOp = "schedule"
	if _, err := p.Schedule(ctx, "rolled-back", "0 3 * * *", func(context.Context) error { return nil }, cron.Options{}); !errors.Is(err, errBridge) {
		t.Fatalf("failed schedule = %v, want errBridge", err)
	}
	if len(p.List()) != 0 {
		t.Fatal("failed schedule leaked a local job record")
	}

	// Schedule with options, RunOnInit error propagation, and RunCount/LastRun tracking.
	initBoom := errors.New("init boom")
	if _, err := p.Schedule(ctx, "init-fail", "0 3 * * *", func(context.Context) error { return initBoom }, cron.Options{
		RunOnInit: true,
		Timezone:  "America/New_York",
		Start:     end,
		End:       start,
	}); !errors.Is(err, initBoom) {
		t.Fatalf("RunOnInit error = %v, want initBoom", err)
	}
	stub.mu.Lock()
	repeat := stub.schedulers["init-fail"]
	stub.mu.Unlock()
	if repeat["tz"] != "America/New_York" || repeat["startDate"] != end.UnixMilli() || repeat["endDate"] != start.UnixMilli() {
		t.Fatalf("schedule repeat options not forwarded: %+v", repeat)
	}
	jobs, err := p.ListContext(ctx)
	if err != nil || len(jobs) != 1 || jobs[0].RunCount != 1 || jobs[0].LastRun.IsZero() || jobs[0].NextRun.IsZero() {
		t.Fatalf("unexpected job state after RunOnInit: %+v %v", jobs, err)
	}

	// Pause / Resume cluster-wide state & error checks.
	if err := p.Pause("missing"); !errors.Is(err, cron.ErrNotFound) {
		t.Fatalf("Pause unknown = %v, want ErrNotFound", err)
	}
	if err := p.Resume("missing"); !errors.Is(err, cron.ErrNotFound) {
		t.Fatalf("Resume unknown = %v, want ErrNotFound", err)
	}
	if err := p.Pause("bad:id"); !errors.Is(err, ErrConfig) {
		t.Fatalf("Pause invalid = %v, want ErrConfig", err)
	}
	if err := p.Pause("init-fail"); err != nil {
		t.Fatal(err)
	}
	jobs, err = p.ListContext(ctx)
	if err != nil || jobs[0].Status != cron.Paused || !jobs[0].NextRun.IsZero() {
		t.Fatalf("paused job state = %+v %v", jobs, err)
	}
	if err := p.Resume("init-fail"); err != nil {
		t.Fatal(err)
	}
	jobs, err = p.ListContext(ctx)
	if err != nil || jobs[0].Status != cron.Active || jobs[0].NextRun.IsZero() {
		t.Fatalf("resumed job state = %+v %v", jobs, err)
	}

	// Post-restart remote-only Cancel succeeds when Redis reports removed=true and fails with ErrNotFound otherwise.
	stub.mu.Lock()
	stub.schedulers["remote-only"] = map[string]any{"pattern": "* * * * *"}
	stub.mu.Unlock()
	if err := p.Cancel("remote-only"); err != nil {
		t.Fatalf("remote-only Cancel failed: %v", err)
	}
	if err := p.Cancel("remote-only"); !errors.Is(err, cron.ErrNotFound) {
		t.Fatalf("missing Cancel = %v, want ErrNotFound", err)
	}
	if err := p.Cancel("init-fail"); err != nil {
		t.Fatal(err)
	}

	// onTick: noOverlap skips overlapping ticks (ack ok=true), handler error acks ok=false and clears running flag,
	// panic acks ok=false, unknown job acks ok=true, and MaxRuns transitions to Completed.
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	var runs atomic.Int32
	if _, err := p.Schedule(ctx, "slow", "* * * * *", func(context.Context) error {
		if runs.Add(1) == 1 {
			started <- struct{}{}
			<-release
			return errors.New("first run failed")
		}
		return nil
	}, cron.Options{NoOverlap: true, MaxRuns: 2}); err != nil {
		t.Fatal(err)
	}
	p.onTick("tick-1", "slow")
	<-started
	p.onTick("tick-overlap", "slow")
	ack := <-stub.acks
	if ack.tick != "tick-overlap" || !ack.ok {
		t.Fatalf("overlapping tick ack = %+v, want ok=true", ack)
	}
	close(release)
	ack = <-stub.acks
	if ack.tick != "tick-1" || ack.ok {
		t.Fatalf("failed handler tick ack = %+v, want ok=false", ack)
	}
	// After failed run, running flag is cleared so the second tick executes and completes MaxRuns=2.
	p.onTick("tick-2", "slow")
	ack = <-stub.acks
	if ack.tick != "tick-2" || !ack.ok {
		t.Fatalf("second tick ack = %+v, want ok=true", ack)
	}
	if runs.Load() != 2 {
		t.Fatalf("runs = %d, want 2", runs.Load())
	}
	// Extra tick after MaxRuns returns ErrComplete -> ack ok=true and status stays Completed with zero NextRun.
	p.onTick("tick-3", "slow")
	ack = <-stub.acks
	if ack.tick != "tick-3" || !ack.ok {
		t.Fatalf("post-MaxRuns tick ack = %+v, want ok=true", ack)
	}
	jobs, err = p.ListContext(ctx)
	if err != nil || len(jobs) != 1 || jobs[0].Status != cron.Completed || !jobs[0].NextRun.IsZero() {
		t.Fatalf("completed job state = %+v %v", jobs, err)
	}
	if err := p.RunNow(ctx, "slow"); !errors.Is(err, cron.ErrComplete) {
		t.Fatalf("RunNow on completed job = %v, want ErrComplete", err)
	}
	// Unknown job tick acks ok=true without error.
	p.onTick("tick-ghost", "ghost")
	ack = <-stub.acks
	if ack.tick != "tick-ghost" || !ack.ok {
		t.Fatalf("unknown job tick ack = %+v, want ok=true", ack)
	}
	// Panicking handler is recovered and acks ok=false.
	if _, err := p.Schedule(ctx, "panicker", "* * * * *", func(context.Context) error { panic("secret panic") }, cron.Options{}); err != nil {
		t.Fatal(err)
	}
	p.onTick("tick-panic", "panicker")
	ack = <-stub.acks
	if ack.tick != "tick-panic" || ack.ok {
		t.Fatalf("panicking tick ack = %+v, want ok=false", ack)
	}

	// ListContext error fallback preserves last known jobs & chunking splits >64 jobs.
	stub.failNextOp = "list"
	fallbackJobs, err := p.ListContext(ctx)
	if !errors.Is(err, errBridge) || len(fallbackJobs) != 2 {
		t.Fatalf("ListContext error fallback = %d jobs, %v", len(fallbackJobs), err)
	}
	for i := range 65 {
		name := fmt.Sprintf("bulk-%02d", i)
		if _, err := p.Schedule(ctx, name, "0 0 * * *", func(context.Context) error { return nil }, cron.Options{}); err != nil {
			t.Fatal(err)
		}
	}
	stub.mu.Lock()
	stub.listChunks = 0
	stub.mu.Unlock()
	allJobs, err := p.ListContext(ctx)
	if err != nil || len(allJobs) != 67 {
		t.Fatalf("chunked ListContext = %d, %v", len(allJobs), err)
	}
	stub.mu.Lock()
	chunks := stub.listChunks
	stub.mu.Unlock()
	if chunks != 2 {
		t.Fatalf("chunked ListContext issued %d RPCs, want 2", chunks)
	}

	// Connection error dispatch covers all 3 documented sources + recovers panics + ignores unknown sources.
	p.onConnectionError("unknown_source")
	p.onConnectionError("redis_connection")
	p.onConnectionError("redis_queue")
	p.onConnectionError("redis_worker")
	var messages []string
	for range 2 {
		select {
		case err := <-reported:
			messages = append(messages, err.Error())
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for sanitized connection error callbacks")
		}
	}
	wantMessages := []string{"bullmq cron: Redis queue is unavailable", "bullmq cron: Redis worker is unavailable"}
	if !slices.Equal(messages, wantMessages) {
		t.Fatalf("connection errors = %v, want %v", messages, wantMessages)
	}

	// Close is idempotent and blocks subsequent mutations with cron.ErrClosed.
	if err := p.Close(ctx); err != nil || p.Close(ctx) != nil {
		t.Fatalf("Close failed: %v", err)
	}
	if _, err := p.Schedule(ctx, "after-close", "* * * * *", func(context.Context) error { return nil }, cron.Options{}); !errors.Is(err, cron.ErrClosed) {
		t.Fatalf("Schedule after Close = %v, want ErrClosed", err)
	}
	if err := p.Cancel("slow"); !errors.Is(err, cron.ErrClosed) {
		t.Fatalf("Cancel after Close = %v, want ErrClosed", err)
	}
	if err := p.RunNow(ctx, "slow"); !errors.Is(err, cron.ErrClosed) {
		t.Fatalf("RunNow after Close = %v, want ErrClosed", err)
	}
	if _, err := p.ListContext(ctx); !errors.Is(err, cron.ErrClosed) {
		t.Fatalf("ListContext after Close = %v, want ErrClosed", err)
	}
}

func TestBullMQConnectionURLAndTLSValidation(t *testing.T) {
	// Connection.URL is used when RedisURL is empty; RedisURL takes precedence.
	const marker = "go-bullmq-conn-secret"
	conn := &RedisConnectionOptions{
		URL:      "rediss://user:" + marker + "@redis.internal:6380/3",
		Host:     "ignored.internal",
		Port:     6379,
		Password: "fallback-password",
		TLS:      &TLSOptions{ServerName: "redis.internal"},
	}
	got, err := resolveRedisURL("", conn)
	if err != nil {
		t.Fatalf("Connection.URL rejected: %v", err)
	}
	parsed, err := url.Parse(got)
	if err != nil || parsed.Scheme != "rediss" || parsed.Hostname() != "redis.internal" || parsed.Port() != "6380" || parsed.Path != "/3" {
		t.Fatalf("Connection.URL not honored: %s", got)
	}
	if pw, ok := parsed.User.Password(); !ok || pw != marker {
		t.Fatal("Connection.URL password lost")
	}

	// Negative fallback DB is rejected even when URL already specifies a path, and non-numeric URL DB paths are rejected.
	if _, err := resolveRedisURL("redis://localhost:6379/0", &RedisConnectionOptions{Database: new(-1)}); !errors.Is(err, ErrConfig) {
		t.Fatalf("negative fallback DB with explicit URL path = %v, want ErrConfig", err)
	}
	for _, badURL := range []string{"redis://localhost:6379/abc", "redis://localhost:6379/1/2", "redis://localhost:6379/-1"} {
		if _, err := resolveRedisURL(badURL, nil); !errors.Is(err, ErrConfig) {
			t.Fatalf("invalid Redis DB URL %q accepted: %v", badURL, err)
		}
	}

	// Empty TLSOptions enables default verified TLS (equivalent to tls: true in TS).
	tlsMap, err := redisTLS(&TLSOptions{})
	if err != nil || tlsMap == nil || len(tlsMap) != 0 {
		t.Fatalf("empty TLSOptions = %#v, %v", tlsMap, err)
	}
	if tlsMap, err := redisTLS(nil); err != nil || tlsMap != nil {
		t.Fatalf("nil TLSOptions = %#v, %v", tlsMap, err)
	}
	if _, err := redisTLS(&TLSOptions{ServerName: "bad host"}); !errors.Is(err, ErrConfig) {
		t.Fatalf("invalid TLS ServerName accepted: %v", err)
	}
	_, certPEM, keyPEM := testClientIdentity(t)
	tlsMap, err = redisTLS(&TLSOptions{ServerName: "redis.internal", RootCAPEM: certPEM, ClientCertPEM: certPEM, ClientKeyPEM: keyPEM})
	if err != nil || tlsMap["servername"] != "redis.internal" || tlsMap["ca"] == "" || tlsMap["cert"] == "" || tlsMap["key"] == "" {
		t.Fatalf("valid TLSOptions rejected: %v", err)
	}

	// Redaction check across Config, RedisConnectionOptions, and TLSOptions.
	for _, sensitive := range []any{
		conn,
		Config{RedisURL: conn.URL, Connection: conn, TLS: &TLSOptions{ClientKeyPEM: []byte(marker)}},
		TLSOptions{ClientKeyPEM: []byte(marker), RootCAPEM: []byte(marker)},
	} {
		raw, err := json.Marshal(sensitive)
		if err != nil || strings.Contains(string(raw), marker) || strings.Contains(fmt.Sprintf("%v %+v %#v", sensitive, sensitive, sensitive), marker) {
			t.Fatalf("sensitive BullMQ config leaked marker: %T", sensitive)
		}
	}
}
