package testkit

import (
	"context"
	"errors"
	"net/mail"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/queue"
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
