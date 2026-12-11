package sqs_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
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
			if action == "ChangeMessageVisibility" && calls[action] == 1 {
				w.Header().Set("Content-Type", "application/x-amz-json-1.0")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]string{"__type": "InvalidParameterValue"})
				return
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
	if err = received[0].Nack(ctx); err == nil {
		t.Fatal("a failed nack was silently accepted")
	}
	if err = received[0].Ack(ctx); err != nil {
		t.Fatal("ack after an attempted nack was not a safe no-op")
	}
	if err = received[0].Nack(ctx); err != nil {
		t.Fatal("nack could not retry the chosen settlement")
	}
	if err = received[0].Nack(ctx); err != nil {
		t.Fatal("repeated nack was not a safe no-op")
	}
	again, err := q.Receive(ctx, queue.ReceiveOptions{Visibility: 5 * time.Second})
	if err != nil || len(again) != 1 {
		t.Fatal("missing second delivery attempt")
	}
	if err = again[0].Ack(ctx); err != nil || again[0].Nack(ctx) != nil {
		t.Fatal("ack or nack after ack did not respect the new delivery attempt")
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
	if calls["GetQueueUrl"] != 1 || calls["DeleteQueue"] != 1 || calls["ChangeMessageVisibility"] != 2 || calls["DeleteMessage"] != 1 {
		t.Fatal("queue operations did not reach expected API actions")
	}
}

func TestSQSFIFODeduplicationDefaults(t *testing.T) {
	const prefix = "codex-test-go-"
	const name = prefix + "fifo-stub"
	var serverHost atomic.Value
	ids := make(chan string, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var message map[string]any
		if json.NewDecoder(r.Body).Decode(&message) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		queueURL := serverHost.Load().(string) + "/000000000000/" + name + ".fifo"
		w.Header().Set("Content-Type", "application/x-amz-json-1.0")
		switch r.Header.Get("X-Amz-Target") {
		case "AmazonSQS.CreateQueue":
			attrs, _ := message["Attributes"].(map[string]any)
			if message["QueueName"] != name+".fifo" || attrs["FifoQueue"] != "true" {
				t.Error("FIFO creation did not identify the scoped queue")
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"QueueUrl": queueURL})
		case "AmazonSQS.SendMessage":
			id, _ := message["MessageDeduplicationId"].(string)
			if message["QueueUrl"] != queueURL || message["MessageGroupId"] != "go-group" || id == "" {
				t.Error("FIFO message did not carry the scoped group and deduplication ID")
			}
			ids <- id
			_ = json.NewEncoder(w).Encode(map[string]string{"MessageId": "go-vendor-id"})
		default:
			t.Error("the FIFO stub received an unexpected AWS operation")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	serverHost.Store(server.URL)
	client := native.NewFromConfig(aws.Config{
		Region:      "us-east-1",
		Credentials: credentials.NewStaticCredentialsProvider("go-example", "local-fixture-signing-key", ""),
	}, func(o *native.Options) { o.BaseEndpoint = aws.String(server.URL) })
	provider := sqs.New(client, prefix)
	ctx := t.Context()
	q, err := provider.Create(ctx, name, queue.Options{FIFO: true})
	if err != nil {
		t.Fatal("could not create the FIFO protocol fixture")
	}
	for _, event := range []queue.Message{
		{ID: "go-client-id", Body: json.RawMessage(`{"fixture":true}`), GroupID: "go-group"},
		{ID: "go-overridden", Body: json.RawMessage(`{"fixture":true}`), GroupID: "go-group", DeduplicationID: "go-explicit-id"},
		{Body: json.RawMessage(`{"fixture":true}`), GroupID: "go-group"},
	} {
		if _, err := q.Send(ctx, event); err != nil {
			t.Fatal("could not send an event with the FIFO protocol fixture")
		}
	}
	if first, second, generated := <-ids, <-ids, <-ids; first != "go-client-id" || second != "go-explicit-id" || len(generated) != 36 {
		t.Fatal("FIFO deduplication did not preserve explicit IDs and generate a fallback")
	}
}

func TestSQSSubscriptionPreservesFailedLease(t *testing.T) {
	const prefix = "codex-test-go-"
	const name = prefix + "subscriber-stub"
	var serverHost atomic.Value
	var acks, polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request map[string]any
		if json.NewDecoder(r.Body).Decode(&request) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		url := serverHost.Load().(string) + "/000000000000/" + name
		out := map[string]any{}
		switch r.Header.Get("X-Amz-Target") {
		case "AmazonSQS.GetQueueUrl":
			out["QueueUrl"] = url
		case "AmazonSQS.ReceiveMessage":
			if request["QueueUrl"] != url || request["WaitTimeSeconds"] != float64(20) || request["MaxNumberOfMessages"] != float64(10) || polls.Add(1) != 1 {
				t.Error("subscriber did not use one scoped long poll with the expected defaults")
			}
			out["Messages"] = []map[string]string{
				{"MessageId": "go-failed", "Body": `{"fixture":true}`, "ReceiptHandle": "go-failed-receipt"},
				{"MessageId": "go-succeeded", "Body": `{"fixture":true}`, "ReceiptHandle": "go-succeeded-receipt"},
			}
		case "AmazonSQS.DeleteMessage":
			if request["QueueUrl"] != url || request["ReceiptHandle"] != "go-succeeded-receipt" {
				t.Error("subscriber acknowledged the wrong lease")
			}
			acks.Add(1)
		default:
			t.Error("subscriber released a failed lease or used an unexpected SQS action")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/x-amz-json-1.0")
		_ = json.NewEncoder(w).Encode(out)
	}))
	defer server.Close()
	serverHost.Store(server.URL)
	client := native.NewFromConfig(aws.Config{
		Region:      "us-east-1",
		Credentials: credentials.NewStaticCredentialsProvider("go-example", "local-fixture-signing-key", ""),
	}, func(o *native.Options) { o.BaseEndpoint = aws.String(server.URL) })
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	provider := sqs.New(client, prefix)
	q, err := provider.Queue(ctx, name)
	if err != nil {
		t.Fatal("subscriber could not resolve its scoped queue")
	}
	subscriber, ok := q.(queue.Subscriber)
	if !ok {
		t.Fatal("SQS left visibility lease behavior to generic polling")
	}
	if _, err := subscriber.Subscribe(ctx, queue.ReceiveOptions{Wait: 21 * time.Second}, func(context.Context, queue.Delivery) error { return nil }); err == nil {
		t.Fatal("subscriber accepted an invalid long-poll duration")
	}
	worker, err := subscriber.Subscribe(ctx, queue.ReceiveOptions{}, func(_ context.Context, value queue.Delivery) error {
		if value.ReceiveCount() != 1 || !value.SentAt().IsZero() {
			t.Error("delivery did not preserve defaults for absent SQS metadata")
		}
		if value.Message().ID == "go-failed" {
			return errors.New("go-test handler failed")
		}
		cancel()
		return nil
	})
	if err != nil {
		t.Fatal("could not subscribe to the scoped SQS fixture")
	}
	defer worker.Stop()
	if err := <-worker.Done; !errors.Is(err, context.Canceled) || acks.Load() != 1 || polls.Load() != 1 {
		t.Fatal("subscriber did not leave failed work leased while acknowledging completed work during shutdown")
	}
}

func TestSQSExplicitAutoCreationAndAccountScope(t *testing.T) {
	const prefix = "codex-test-go-"
	const account = "111122223333"
	const credential = "go-synthetic-sqs-key"
	var lock sync.Mutex
	calls := make(map[string]int)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		action := strings.TrimPrefix(r.Header.Get("X-Amz-Target"), "AmazonSQS.")
		calls[action]++
		var request struct{ QueueName, QueueOwnerAWSAccountId string }
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || !strings.HasPrefix(request.QueueName, prefix) ||
			!strings.Contains(r.Header.Get("Authorization"), credential) {
			t.Error("local SQS request lost fixture scope or explicit credentials")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/x-amz-json-1.0")
		switch action {
		case "GetQueueUrl":
			if request.QueueOwnerAWSAccountId != account {
				t.Error("queue lookup omitted its requested AWS account")
			}
			if request.QueueName == prefix+"wrong-account" {
				_ = json.NewEncoder(w).Encode(map[string]string{"QueueUrl": "http://" + r.Host + "/222233334444/" + request.QueueName})
				return
			}
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"__type": "com.amazonaws.sqs#QueueDoesNotExist", "message": "go-missing"})
		case "CreateQueue":
			if request.QueueName != prefix+"opt-in" {
				t.Error("a missing queue was implicitly created outside its requested lifecycle")
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"QueueUrl": "http://" + r.Host + "/" + account + "/" + request.QueueName})
		default:
			t.Error("unexpected SQS fixture operation")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	for _, key := range []string{"SQS_ENDPOINT", "AWS_ENDPOINT_URL_SQS", "AWS_ENDPOINT_URL"} {
		t.Setenv(key, "")
	}
	if _, err := sqs.Open(t.Context(), sqs.Config{Endpoint: server.URL, Prefix: prefix}); err == nil {
		t.Fatal("custom endpoint implicitly reused normal AWS credentials")
	}
	settings := sqs.Config{Endpoint: server.URL, AccountID: account, Prefix: prefix,
		Credentials: credentials.NewStaticCredentialsProvider(credential, "go-synthetic-fixture-secret", "")}
	provider, err := sqs.Open(t.Context(), settings)
	if err != nil {
		t.Fatal("SQS rejected its scoped local fixture")
	}
	if q, err := provider.Queue(t.Context(), prefix+"opt-in"); err == nil || q != nil {
		t.Fatal("a missing queue auto-created before explicit opt-in")
	}
	settings.AutoCreateQueues = true
	provider, err = sqs.Open(t.Context(), settings)
	if err != nil {
		t.Fatal("SQS rejected opt-in auto-creation")
	}
	if q, err := provider.Queue(t.Context(), prefix+"opt-in"); err != nil || q == nil || q.Name() != prefix+"opt-in" {
		t.Fatal("opt-in auto-creation did not return the scoped standard queue")
	}
	if _, err := provider.Queue(t.Context(), prefix+"missing.fifo"); err == nil {
		t.Fatal("a FIFO queue was implicitly created as a standard queue")
	}
	if err := provider.Delete(t.Context(), prefix+"missing"); err == nil {
		t.Fatal("deleting a missing queue bypassed the explicit create policy")
	}
	if _, err := provider.Queue(t.Context(), prefix+"wrong-account"); err == nil {
		t.Fatal("a queue URL from a different AWS account was accepted")
	}
	lock.Lock()
	defer lock.Unlock()
	if calls["CreateQueue"] != 1 || calls["GetQueueUrl"] != 5 || strings.Contains(fmt.Sprintf("%+v %#v", settings, provider), credential) {
		t.Fatal("unexpected SQS lifecycle effects or credential diagnostics")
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
	if err = delivery.Ack(ctx); err != nil {
		t.Fatalf("repeated live settlement failed (%s)", serviceError(err))
	}
	again := receive()
	if again.ReceiveCount() < 2 {
		t.Fatal("live message was not redelivered")
	}
	if err = again.Ack(ctx); err != nil {
		t.Fatalf("live acknowledgement failed (%s)", serviceError(err))
	}
	if _, err = q.Send(ctx, message); err != nil {
		t.Fatalf("isolated SQS subscriber fixture failed to send (%s)", serviceError(err))
	}
	workerCtx, stop := context.WithCancel(ctx)
	defer stop()
	worker, err := q.(queue.Subscriber).Subscribe(workerCtx, queue.ReceiveOptions{Limit: 1, Visibility: 7 * time.Second, Wait: 5 * time.Second}, func(_ context.Context, live queue.Delivery) error {
		if string(live.Message().Body) != string(message.Body) {
			t.Error("the scoped live worker received an unexpected fixture")
		}
		stop()
		return nil
	})
	if err != nil {
		t.Fatal("could not start a subscriber on the isolated SQS queue")
	}
	defer worker.Stop()
	if err = <-worker.Done; !errors.Is(err, context.Canceled) {
		t.Fatal("the live SQS subscriber did not handle and settle the scoped delivery")
	}
}

func serviceError(err error) string {
	var service smithy.APIError
	if errors.As(err, &service) {
		return service.ErrorCode()
	}
	return "transport or configuration failure"
}
