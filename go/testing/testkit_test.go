package testkit

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/mail"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestIsolatedProviderFixtures(t *testing.T) {
	ctx := t.Context()
	db := new(Database)
	db.SetResult(QueryResult{Rows: database.Rows{Values: [][]any{{"go-default"}}}})
	db.SetResultOnce(QueryResult{Rows: database.Rows{Values: [][]any{{"go-first"}}}})
	db.SetResultOnce(QueryResult{Affected: 2})
	connection, err := db.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	if result, err := connection.Query(ctx, "SELECT $1", "go-initial"); err != nil || result.Values[0][0] != "go-first" {
		t.Fatal("connection did not consume the first result from the shared FIFO")
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Close()
	if rows, err := tx.Exec(ctx, "UPDATE go_fixture SET item = $1", "go-update"); err != nil || rows != 2 {
		t.Fatal("transaction did not consume the second scripted statement result")
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Query(ctx, "SELECT 1"); !errors.Is(err, database.ErrTransactionFinished) {
		t.Fatal("closed test transaction still executed")
	}
	if result, err := db.Query(ctx, "SELECT 1"); err != nil || result.Values[0][0] != "go-default" {
		t.Fatal("persistent fallback result disappeared")
	}
	if statements := db.Statements(); len(statements) != 3 || statements[0].Args[0] != "go-initial" || statements[1].Operation != "exec" {
		t.Fatal("query recorder lost arguments or call order")
	}
	db.Reset()
	if len(db.Statements()) != 0 {
		t.Fatal("reset retained earlier recorded statements")
	}
	mailbox := new(Email)
	injected := errors.New("go-test failure")
	mailbox.FailNext(injected)
	message := emails.Message{Subject: "go-example", To: []mail.Address{{Address: "go-user@example.invalid"}}}
	if _, err := mailbox.SendMail(ctx, message); !errors.Is(err, injected) {
		t.Fatal("email failure was not consumed once")
	}
	if result, err := mailbox.SendMail(ctx, message); err != nil || len(result.Accepted) != 1 || len(mailbox.Messages()) != 1 {
		t.Fatal("retry did not record the isolated email payload")
	}
	log := new(Logger)
	log.Log(ctx, logger.Warn, "go-warning", logger.Field{Key: "go-field", Value: true})
	log.Log(ctx, logger.Info, "go-informational")
	if entries := log.ByLevel(logger.Warn); len(entries) != 1 || entries[0].Message != "go-warning" {
		t.Fatal("mock logger lost severity levels")
	}
	cacheProvider, err := NewCache()
	if err != nil {
		t.Fatal(err)
	}
	defer cacheProvider.Close()
	if err := cache.WriteJSON(ctx, cacheProvider, "go-test-cache", 42, cache.Options{}); err != nil {
		t.Fatal(err)
	}
	if n, found, err := cache.ReadJSON[int](ctx, cacheProvider, "go-test-cache"); err != nil || !found || n != 42 {
		t.Fatal("native cache test provider failed a value round trip")
	}
	queueProvider, err := NewQueue()
	if err != nil {
		t.Fatal(err)
	}
	defer queueProvider.Close()
	channel, err := queueProvider.Create(ctx, "go-fixture-queue", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := channel.Send(ctx, queue.Message{Body: []byte(`"go-job"`)}); err != nil {
		t.Fatal(err)
	}
	if messages, err := channel.Receive(ctx, queue.ReceiveOptions{Limit: 1}); err != nil || len(messages) != 1 || string(messages[0].Message().Body) != `"go-job"` {
		t.Fatal("native queue test provider failed a delivery round trip")
	}
}

func TestPortableFixturesAndHelpers(t *testing.T) {
	const date = "2026-12-07T12:00:00.000Z"
	now, _ := time.Parse(time.RFC3339Nano, date)
	fixtures := Fixtures{Clock: func() time.Time { return now }}
	user := fixtures.User(UserFixture{Username: "go-known"})
	device := fixtures.Device(DeviceFixture{UserID: user.ID})
	session := fixtures.Session(SessionFixture{UserID: user.ID, DeviceID: device.ID})
	if user.Username != "go-known" || user.Email == nil || user.ID == "" || user.CreatedAt != date || device.Platform != "web" || session.ExpiresAt != "2026-12-14T12:00:00.000Z" || session.Token == "" {
		t.Fatal("fixture defaults or owning identifiers did not match their contract")
	}
	all := Many(4, func(index int) int { return index * 2 })
	if len(all) != 4 || all[3] != 6 {
		t.Fatal("batch fixture helper lost its index")
	}
	spy := NewSpy(func(n int) int { return n * 2 })
	if spy.Invoke(5) != 10 || len(spy.Calls()) != 1 || spy.Calls()[0].Argument != 5 {
		t.Fatal("spy lost its argument, result or call order")
	}
	deferred := NewDeferred[int]()
	deferred.Finish(3, nil)
	deferred.Finish(4, nil)
	for range 2 {
		if value, err := deferred.Await(t.Context()); err != nil || value != 3 {
			t.Fatal("deferred result was not stable after completion")
		}
	}
	count := 0
	if err := WaitFor(t.Context(), time.Millisecond, func() bool { count++; return count == 2 }); err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if err := WaitFor(canceled, time.Second, func() bool { return false }); !errors.Is(err, context.Canceled) {
		t.Fatal("wait helper ignored cancellation")
	}
}

func TestProviderSnapshotsAndReset(t *testing.T) {
	ctx := t.Context()
	cacheProvider, err := NewCache()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cacheProvider.Close() })
	if err := cacheProvider.Set(ctx, "go-fixture", []byte("go-value"), cache.Options{Tags: []string{"go-tag"}}); err != nil {
		t.Fatal(err)
	}
	entries, err := cacheProvider.Snapshot(ctx)
	if err != nil || string(entries["go-fixture"].Value) != "go-value" || len(entries["go-fixture"].Tags) != 1 || entries["go-fixture"].Tags[0] != "go-tag" {
		t.Fatal("cache snapshot did not expose the stored value and tag")
	}
	entries["go-fixture"].Value[0] = 'x'
	entries["go-fixture"].Tags[0] = "go-changed"
	if err := cacheProvider.InvalidateTag(ctx, "go-tag"); err != nil {
		t.Fatal(err)
	}
	if entries, err := cacheProvider.Snapshot(ctx); err != nil || len(entries) != 0 {
		t.Fatal("mutating a cache snapshot affected provider state")
	}
	if err := cacheProvider.Clear(ctx); err != nil {
		t.Fatal(err)
	}
	queueProvider, err := NewQueue()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = queueProvider.Close() })
	handle, err := queueProvider.Queue(ctx, "go-fixture")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := handle.Send(ctx, queue.Message{Body: []byte(`"go-queued"`)}); err != nil {
		t.Fatal(err)
	}
	queues, err := queueProvider.Snapshot(ctx)
	if err != nil || len(queues["go-fixture"]) != 1 || string(queues["go-fixture"][0].Body) != `"go-queued"` {
		t.Fatal("queue snapshot did not expose the pending message")
	}
	queues["go-fixture"][0].Body[1] = 'x'
	deliveries, err := handle.Receive(ctx, queue.ReceiveOptions{Limit: 1})
	if err != nil || len(deliveries) != 1 || string(deliveries[0].Message().Body) != `"go-queued"` || deliveries[0].ReceiveCount() != 1 {
		t.Fatal("queue snapshot changed or leased the pending message")
	}
	if err := queueProvider.Reset(ctx); err != nil {
		t.Fatal(err)
	}
	if names, err := queueProvider.List(ctx); err != nil || len(names) != 0 {
		t.Fatal("queue reset retained a previous queue")
	}
	if _, err := handle.Send(ctx, queue.Message{Body: []byte(`"go-expired"`)}); err == nil {
		t.Fatal("a previous handle could send after queue reset")
	}
	if _, err := queueProvider.Queue(ctx, "go-fixture"); err != nil {
		t.Fatal(err)
	}
	mailbox := new(Email)
	message := emails.Message{To: []mail.Address{{Address: "go-to@example.invalid"}}, CC: []mail.Address{{Address: "go-cc@example.invalid"}}}
	if result, err := mailbox.SendMail(ctx, message); err != nil || len(result.Accepted) != 1 || result.Accepted[0] != "go-to@example.invalid" || result.Rejected == nil || result.Response != "OK" || !strings.HasPrefix(result.MessageID, "go-mock-") {
		t.Fatal("email result lost the mock transport's direct recipient or delivery metadata")
	}
	mailbox.Messages()[0].CC[0].Address = "go-change@example.invalid"
	if mailbox.Messages()[0].CC[0].Address != "go-cc@example.invalid" {
		t.Fatal("email snapshot allowed mutation of recorded messages")
	}
	mailbox.FailNext(errors.New("go-mail failure"))
	mailbox.Reset()
	if len(mailbox.Messages()) != 0 {
		t.Fatal("email reset retained a previously recorded message")
	}
	if _, err := mailbox.SendMail(ctx, message); err != nil {
		t.Fatal("email reset retained a pending failure")
	}
	log := new(Logger)
	log.SetLevel(logger.Error)
	if log.GetLevel() != logger.Trace {
		t.Fatal("the capture logger must expose its all-level setting")
	}
	log.Log(ctx, logger.Trace, "go-trace")
	if len(log.ByLevel(logger.Trace)) != 1 {
		t.Fatal("a configured threshold suppressed a captured test message")
	}
}

func TestSpyFailuresAndDeadlineHelpers(t *testing.T) {
	expected := &net.AddrError{Err: "go-unavailable", Addr: "go-address"}
	if found, err := ExpectError[*net.AddrError](func() error { return fmt.Errorf("go-wrapped: %w", expected) }); err != nil || found != expected {
		t.Fatal("typed error helper failed to inspect a wrapped error")
	}
	if _, err := ExpectError[*net.AddrError](func() error { return context.Canceled }); !errors.Is(err, context.Canceled) {
		t.Fatal("typed error mismatch discarded its original cause")
	}
	if _, err := ExpectError[error](func() error { return nil }); err == nil {
		t.Fatal("error helper passed an operation that succeeded")
	}
	var spy *Spy[int, int]
	spy = NewSpy(func(value int) int {
		if spy.Count() == 0 {
			t.Fatal("spy must record the call before invoking the operation")
		}
		if value < 0 {
			panic(expected)
		}
		return value * 2
	})
	func() {
		defer func() {
			if recover() != expected {
				t.Error("spy swallowed or changed the operation panic")
			}
		}()
		spy.Invoke(-1)
	}()
	if result := spy.Invoke(2); result != 4 {
		t.Fatal("spy failed to return the underlying result")
	}
	if calls := spy.Calls(); len(calls) != 2 || calls[0].Argument != -1 || calls[0].Returned || !calls[1].Returned || calls[1].Result != 4 {
		t.Fatal("spy failed to distinguish a panic from a returned result")
	}
	spy.Reset()
	if spy.Count() != 0 {
		t.Fatal("spy reset retained calls")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if err := WaitFor(ctx, time.Hour, func() bool { return errors.Is(ctx.Err(), context.DeadlineExceeded) }); err != nil {
		t.Fatalf("wait helper skipped the final deadline check: %v", err)
	}
}

func TestMockQueueSubscription(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	provider, err := NewQueue()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	registry := new(bond.Registry)
	if err := queue.SetProvider(registry, provider); err != nil {
		t.Fatal(err)
	}
	const name = "go-fixture-subscription"
	received := make(chan string, 1)
	subscription, err := queue.Subscribe(ctx, registry, name, queue.ReceiveOptions{Limit: 1, Wait: time.Second}, func(ctx context.Context, delivery queue.Delivery) error {
		if err := delivery.Ack(ctx); err != nil {
			return err
		}
		received <- string(delivery.Message().Body)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer subscription.Stop()
	channel, err := provider.Queue(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := channel.Send(ctx, queue.Message{Body: []byte(`"go-event"`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case value := <-received:
		if value != `"go-event"` {
			t.Fatalf("subscriber received the wrong test payload: %s", value)
		}
	case <-ctx.Done():
		t.Fatal("test queue did not deliver to the subscriber")
	}
	subscription.Stop()
	select {
	case <-subscription.Done:
	case <-ctx.Done():
		t.Fatal("test queue subscription did not stop")
	}
	if waiting, err := channel.Size(ctx); err != nil || waiting != 0 {
		t.Fatal("subscriber acknowledgment did not remove its message")
	}
}
