package sqs_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	native "github.com/aws/aws-sdk-go-v2/service/sqs"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/bonds/queue/sqs"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func TestSQSProtocol(t *testing.T) {
	const prefix = "codex-test-go-"
	const name = prefix + "stub"
	var mu sync.Mutex
	calls := make(map[string]int)
	var queueURL string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		target := r.Header.Get("X-Amz-Target")
		action := strings.TrimPrefix(target, "AmazonSQS.")
		calls[action]++
		var message map[string]any
		if err := json.NewDecoder(r.Body).Decode(&message); err != nil {
			w.WriteHeader(400)
			return
		}
		if requested, ok := message["QueueName"].(string); ok && requested != name {
			t.Error("stub received a request for an unrelated queue")
			w.WriteHeader(400)
			return
		}
		if received, ok := message["QueueUrl"].(string); ok && received != queueURL {
			t.Error("stub received an unrelated queue URL")
			w.WriteHeader(400)
			return
		}
		out := map[string]any{}
		switch action {
		case "CreateQueue", "GetQueueUrl":
			out["QueueUrl"] = queueURL
		case "ListQueues":
			if message["QueueNamePrefix"] != prefix {
				t.Error("provider listed queues without its configured prefix")
			}
			out["QueueUrls"] = []string{queueURL}
		case "SendMessage":
			if message["MessageBody"] != `{"value":"go-test"}` {
				t.Error("unexpected JSON serialization")
			}
			out["MessageId"] = "go-message"
		case "SendMessageBatch":
			out["Successful"] = []map[string]string{{"Id": "0", "MessageId": "go-batch-1"}}
			out["Failed"] = []map[string]any{{"Id": "1", "Code": "InternalError", "SenderFault": false}}
		case "ReceiveMessage":
			out["Messages"] = []map[string]any{{
				"MessageId": "go-message", "Body": `{"value":"go-test"}`, "ReceiptHandle": "go-receipt",
				"Attributes":        map[string]string{"ApproximateReceiveCount": "2", "SentTimestamp": "1750000000000"},
				"MessageAttributes": map[string]any{"sample": map[string]string{"DataType": "String.Boolean", "StringValue": "true"}},
			}}
		case "DeleteMessage", "ChangeMessageVisibility":
			if message["ReceiptHandle"] != "go-receipt" {
				t.Error("incorrect receipt handle")
			}
		case "GetQueueAttributes":
			out["Attributes"] = map[string]string{"ApproximateNumberOfMessages": "1"}
		case "PurgeQueue", "DeleteQueue":
		default:
			t.Error("unexpected SQS action")
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/x-amz-json-1.0")
		if err := json.NewEncoder(w).Encode(out); err != nil {
			t.Error("could not write protocol fixture")
		}
	}))
	defer server.Close()
	mu.Lock()
	queueURL = server.URL + "/000000000000/" + name
	mu.Unlock()
	client := native.NewFromConfig(aws.Config{
		Region:      "us-east-1",
		Credentials: credentials.NewStaticCredentialsProvider("go-example", "local-fixture-signing-key", ""),
	}, func(o *native.Options) { o.BaseEndpoint = aws.String(server.URL) })
	p := sqs.New(client, prefix)
	ctx := t.Context()
	if _, err := p.Queue(ctx, "other-queue"); err == nil {
		t.Fatal("out-of-scope queue accepted")
	}
	q, err := p.Create(ctx, name, queue.Options{Visibility: 5 * time.Second})
	if err != nil || q.Name() != name {
		t.Fatalf("stub queue create failed: %T %v", err, err)
	}
	if err = p.Ping(ctx); err != nil {
		t.Fatal("stub ping failed")
	}
	names, err := p.List(ctx)
	if err != nil || len(names) != 1 || names[0] != name {
		t.Fatal("scoped list omitted the test queue")
	}
	msg := queue.Message{Body: json.RawMessage(`{"value":"go-test"}`)}
	if id, err := q.Send(ctx, msg); err != nil || id != "go-message" {
		t.Fatal("send did not return the service message ID")
	}
	ids, err := q.SendBatch(ctx, []queue.Message{msg, msg})
	var batch *queue.BatchError
	if !errors.As(err, &batch) || batch.Confirmed != 1 || len(ids) != 1 || ids[0] != "go-batch-1" {
		t.Fatal("partial batch confirmation was lost")
	}
	received, err := q.Receive(ctx, queue.ReceiveOptions{Visibility: 5 * time.Second})
	if err != nil || len(received) != 1 || received[0].ReceiveCount() != 2 ||
		received[0].Message().Attributes["sample"] != true || received[0].SentAt().IsZero() {
		t.Fatal("delivery did not preserve service metadata")
	}
	if err = received[0].Nack(ctx); err != nil {
		t.Fatal("nack failed")
	}
	if err = received[0].Ack(ctx); err != nil {
		t.Fatal("ack failed")
	}
	if size, err := q.Size(ctx); err != nil || size != 1 {
		t.Fatal("size did not read the intended queue")
	}
	if err = q.Purge(ctx); err != nil {
		t.Fatal("stub purge failed")
	}
	if err = p.Delete(ctx, name); err != nil {
		t.Fatal("stub delete failed")
	}
	mu.Lock()
	defer mu.Unlock()
	if calls["GetQueueUrl"] != 1 || calls["DeleteQueue"] != 1 || calls["ChangeMessageVisibility"] != 1 {
		t.Fatal("queue operations did not reach expected API actions")
	}
}

func TestSQSLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_SQS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_SQS=1 to create one isolated SQS test queue")
	}
	const prefix = "codex-test-go-"
	name := prefix + strings.ToLower(rand.Text())
	ctx, cancel := context.WithTimeout(t.Context(), 70*time.Second)
	defer cancel()
	p, err := sqs.Open(ctx, sqs.Config{Prefix: prefix})
	if err != nil {
		t.Fatal("could not load configured AWS identity")
	}
	defer p.Close()
	q, err := p.Create(ctx, name, queue.Options{Visibility: 7 * time.Second, Retention: time.Hour})
	if err != nil {
		t.Fatalf("could not create isolated SQS queue (%s)", serviceError(err))
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := p.Delete(cleanup, name); err != nil {
			t.Errorf("isolated SQS queue cleanup failed (%s)", serviceError(err))
		}
	}()
	if q.Name() != name {
		t.Fatal("SQS returned an unexpected queue")
	}
	message := queue.Message{Body: json.RawMessage(`{"purpose":"go-conformance"}`), Attributes: map[string]any{"suite": "go-sqs", "retry": true}}
	if _, err = q.Send(ctx, message); err != nil {
		t.Fatalf("isolated SQS send failed (%s)", serviceError(err))
	}
	receive := func() queue.Delivery {
		t.Helper()
		for range 3 {
			batch, err := q.Receive(ctx, queue.ReceiveOptions{Limit: 1, Visibility: 7 * time.Second, Wait: 5 * time.Second})
			if err != nil {
				t.Fatalf("isolated SQS receive failed (%s)", serviceError(err))
			}
			if len(batch) == 1 {
				return batch[0]
			}
		}
		t.Fatal("isolated queue did not return the sent message")
		return nil
	}
	delivery := receive()
	if string(delivery.Message().Body) != string(message.Body) || delivery.Message().Attributes["retry"] != true {
		t.Fatal("live message did not match the test fixture")
	}
	if err = delivery.Nack(ctx); err != nil {
		t.Fatalf("live negative acknowledgement failed (%s)", serviceError(err))
	}
	again := receive()
	if again.ReceiveCount() < 2 {
		t.Fatal("live message was not redelivered")
	}
	if err = again.Ack(ctx); err != nil {
		t.Fatalf("live acknowledgement failed (%s)", serviceError(err))
	}
}

func serviceError(err error) string {
	var service smithy.APIError
	if errors.As(err, &service) {
		return service.ErrorCode()
	}
	return "transport or configuration failure"
}
