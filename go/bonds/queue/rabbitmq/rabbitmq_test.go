package rabbitmq_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/rabbitmq"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func TestRabbitMQLive(t *testing.T) {
	address := os.Getenv("RABBITMQ_URL")
	if address == "" {
		t.Skip("set RABBITMQ_URL for live RabbitMQ conformance")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	const prefix = "go-queue-"
	name := prefix + strings.ToLower(rand.Text())
	p, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not connect to RabbitMQ test service")
	}
	defer p.Close()
	if _, err = p.Queue(ctx, "unrelated-queue"); err == nil {
		t.Fatal("out-of-scope queue name accepted")
	}
	q, err := p.Create(ctx, name, queue.Options{Visibility: 2 * time.Second})
	if err != nil {
		t.Fatal("could not create isolated RabbitMQ queue")
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := p.Delete(cleanup, name); err != nil {
			t.Error("could not delete isolated RabbitMQ queue")
		}
	}()
	q, err = p.Queue(ctx, name)
	if err != nil {
		t.Fatal("could not open a second handle")
	}
	first := queue.Message{ID: "go-fixture-1", Body: json.RawMessage(`{"test":1}`), Attributes: map[string]any{"enabled": true}}
	second := queue.Message{ID: "go-fixture-2", Body: json.RawMessage(`{"test":2}`)}
	ids, err := q.SendBatch(ctx, []queue.Message{first, second})
	if err != nil || len(ids) != 2 || ids[0] != first.ID || ids[1] != second.ID {
		t.Fatal("confirmed batch IDs differ from sent messages")
	}
	if size, err := q.Size(ctx); err != nil || size != 2 {
		t.Fatal("broker did not report both messages")
	}
	deliveries, err := q.Receive(ctx, queue.ReceiveOptions{Limit: 2, Visibility: 2 * time.Second})
	if err != nil || len(deliveries) != 2 {
		t.Fatal("broker did not deliver the sent batch")
	}
	delivered := deliveries[0].Message()
	if delivered.ID != first.ID || string(delivered.Body) != string(first.Body) || delivered.Attributes["enabled"] != true ||
		deliveries[0].ReceiveCount() != 1 || deliveries[0].SentAt().IsZero() {
		t.Fatal("delivery did not preserve payload and attributes")
	}
	if err = deliveries[0].Ack(ctx); err != nil {
		t.Fatal("ack failed")
	}
	if err = deliveries[1].Nack(ctx); err != nil {
		t.Fatal("nack failed")
	}
	retry, err := q.Receive(ctx, queue.ReceiveOptions{Visibility: time.Second, Wait: time.Second})
	if err != nil || len(retry) != 1 || retry[0].Message().ID != second.ID || retry[0].ReceiveCount() < 2 {
		t.Fatal("nack did not requeue the second message")
	}
	if err = retry[0].Ack(ctx); err != nil {
		t.Fatal("redelivered message ack failed")
	}
	if size, err := q.Size(ctx); err != nil || size != 0 {
		t.Fatal("acknowledged queue is not empty")
	}
	if _, err = q.Send(ctx, first); err != nil {
		t.Fatal("lease fixture send failed")
	}
	if _, err = q.Receive(ctx, queue.ReceiveOptions{Visibility: 100 * time.Millisecond}); err != nil {
		t.Fatal("could not lease message for timeout test")
	}
	retry, err = q.Receive(ctx, queue.ReceiveOptions{Visibility: time.Second, Wait: 2 * time.Second})
	if err != nil || len(retry) != 1 || retry[0].ReceiveCount() < 2 {
		t.Fatal("expired delivery lease was not requeued")
	}
	if err = retry[0].Ack(ctx); err != nil {
		t.Fatal("lease cleanup failed")
	}
}
