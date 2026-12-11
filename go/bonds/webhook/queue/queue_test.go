package queue

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/webhook"
)

type senderFunc func(context.Context, string, http.Header, []byte) (int, error)

func (fn senderFunc) Validate(string) error { return nil }
func (fn senderFunc) Post(ctx context.Context, address string, header http.Header, raw []byte) (int, error) {
	return fn(ctx, address, header, raw)
}

func TestWebhookQueueAcceptanceAndFinalReceipt(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	keys := make(chan string, 3)
	var attempts atomic.Int32
	sender := senderFunc(func(ctx context.Context, _ string, header http.Header, raw []byte) (int, error) {
		if !webhook.Verify(raw, []byte("go-queue-fixture"), header.Get("X-Webhook-Signature")) {
			t.Error("queue did not sign its payload")
		}
		keys <- header.Get("X-Webhook-Delivery-Id")
		switch attempts.Add(1) {
		case 1:
			close(entered)
			select {
			case <-release:
			case <-ctx.Done():
				return 0, ctx.Err()
			}
			return 503, nil
		case 2:
			return 503, nil
		default:
			return 204, nil
		}
	})
	p, err := newProvider(Config{BaseDelay: time.Millisecond, Concurrency: 1}, sender)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	defer p.Shutdown(ctx)
	retries := 1
	reg, err := p.Register(ctx, "https://example.com/go-queue", []string{"go-queue-fixture"}, webhook.Options{Secret: "go-queue-fixture", RetryCount: &retries})
	if err != nil {
		t.Fatal(err)
	}
	result, err := p.Dispatch(ctx, "go-queue-fixture", map[string]string{"id": "go-queued-event"})
	if err != nil || len(result) != 1 || result[0].Status != 202 || !result[0].Success {
		t.Fatal("queue returned an outcome in place of its acceptance receipt")
	}
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("accepted delivery did not start")
	}
	if log, err := p.GetDeliveryLog(ctx, reg.ID, webhook.Page{}); err != nil || len(log) != 0 {
		t.Fatal("queue recorded a successful result before the receiver answered")
	}
	close(release)
	failed := waitDelivery(t, p, ctx, reg.ID, result[0].DeliveryID)
	if failed.Success || failed.Status != 503 || attempts.Load() != 2 {
		t.Fatal("queue did not record its actual terminal failure or honored the wrong retry count")
	}
	retry, err := p.Retry(ctx, failed.ID)
	if err != nil || retry.DeliveryID == failed.ID || retry.Status != 202 {
		t.Fatal("retry did not return a new acceptance receipt")
	}
	sent := waitDelivery(t, p, ctx, reg.ID, retry.DeliveryID)
	if !sent.Success || sent.Status != 204 {
		t.Fatal("retry result did not record the successful receiver status")
	}
	first, automatic, manual := <-keys, <-keys, <-keys
	if first == "" || first != automatic || first != manual {
		t.Fatal("queued retry changed the logical delivery key")
	}
}

func TestWebhookQueueCapacityAndShutdown(t *testing.T) {
	started := make(chan struct{}, 1)
	sender := senderFunc(func(ctx context.Context, _ string, _ http.Header, _ []byte) (int, error) {
		started <- struct{}{}
		<-ctx.Done()
		return 0, ctx.Err()
	})
	p, err := newProvider(Config{Concurrency: 1, Capacity: 1}, sender)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	defer p.Shutdown(ctx)
	if _, err := p.Register(ctx, "https://example.com/go-capacity", []string{"go-capacity"}, webhook.Options{}); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Dispatch(ctx, "go-capacity", nil); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("queue worker did not run")
	}
	if _, err := p.Dispatch(ctx, "go-capacity", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Dispatch(ctx, "go-capacity", nil); !errors.Is(err, webhook.ErrQueueFull) {
		t.Fatal("overloaded webhook queue accepted more work")
	}
	shutdown, stop := context.WithTimeout(ctx, 10*time.Millisecond)
	defer stop()
	if err := p.Shutdown(shutdown); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("queue ignored the shutdown deadline")
	}
	if err := p.Shutdown(ctx); err != nil {
		t.Fatal("queue did not finish shutting down when the send stopped")
	}
	if _, err := p.Dispatch(ctx, "go-capacity", nil); !errors.Is(err, webhook.ErrClosed) {
		t.Fatal("closed queue accepted new jobs")
	}
}

func TestWebhookQueueLiveDeliveryHistory(t *testing.T) {
	firstReceived, releaseFirst := make(chan struct{}), make(chan struct{})
	keyByBody := make(chan string, 2)
	const signing = "go-queued-live-signing-fixture"
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 1024))
		if err != nil || r.Method != http.MethodPost || r.URL.Path != "/go-queue-live" ||
			r.Header.Get("X-Webhook-Event") != "go-queue-live" || r.Header.Get("X-Go-Record") != "go-queue-live-record" ||
			!webhook.Verify(raw, []byte(signing), r.Header.Get("X-Go-Queue-Signature")) {
			t.Error("local receiver did not get the scoped signed delivery")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		keyByBody <- r.Header.Get("X-Webhook-Delivery-Id")
		switch string(raw) {
		case `{"id":"go-first"}`:
			close(firstReceived)
			select {
			case <-releaseFirst:
			case <-r.Context().Done():
				return
			}
		case `{"id":"go-second"}`:
		default:
			t.Error("local receiver did not get the immutable enqueue payload")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer receiver.Close()
	sender := senderFunc(func(ctx context.Context, address string, header http.Header, raw []byte) (int, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, address, bytes.NewReader(raw))
		if err != nil {
			return 0, err
		}
		req.Header = header
		response, err := receiver.Client().Do(req)
		if err != nil {
			return 0, err
		}
		defer response.Body.Close()
		return response.StatusCode, nil
	})
	zero := 0
	provider, err := newProvider(Config{Concurrency: 2, MaxRetries: &zero, SignatureHeader: "X-Go-Queue-Signature"}, sender)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	defer provider.Shutdown(ctx)
	reg, err := provider.Register(ctx, receiver.URL+"/go-queue-live", []string{"go-queue-live"}, webhook.Options{
		Secret: signing, Headers: http.Header{"X-Go-Record": {"go-queue-live-record"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	registered, err := provider.List(ctx)
	if err != nil || len(registered) != 1 || registered[0].ID != reg.ID || !registered[0].Active {
		t.Fatal("queue did not list its live registration")
	}
	payload := map[string]string{"id": "go-first"}
	first, err := provider.Dispatch(ctx, "go-queue-live", payload)
	if err != nil || len(first) != 1 || first[0].Status != 202 || first[0].DurationMS != 0 {
		t.Fatal("first accepted job did not have a queue receipt")
	}
	payload["id"] = "go-second"
	select {
	case <-firstReceived:
	case <-ctx.Done():
		t.Fatal("first queued job did not reach the live receiver")
	}
	second, err := provider.Dispatch(ctx, "go-queue-live", payload)
	if err != nil || len(second) != 1 || second[0].Status != 202 || second[0].DeliveryID == first[0].DeliveryID {
		t.Fatal("second accepted job did not have an independent receipt")
	}
	secondTerminal := waitDelivery(t, provider, ctx, reg.ID, second[0].DeliveryID)
	close(releaseFirst)
	firstTerminal := waitDelivery(t, provider, ctx, reg.ID, first[0].DeliveryID)
	if !firstTerminal.Success || !secondTerminal.Success || firstTerminal.Status != 204 || secondTerminal.Status != 204 ||
		!firstTerminal.CreatedAt.Before(secondTerminal.CreatedAt) || <-keyByBody != first[0].DeliveryID || <-keyByBody != second[0].DeliveryID {
		t.Fatal("live delivery receipts did not match the enqueue order and actual 204 replies")
	}
	for offset, want := range []string{second[0].DeliveryID, first[0].DeliveryID} {
		page, err := provider.GetDeliveryLog(ctx, reg.ID, webhook.Page{Offset: offset, Limit: 1})
		if err != nil || len(page) != 1 || page[0].ID != want {
			t.Fatal("out-of-order completion changed the dated delivery history or pagination")
		}
	}
	if err := provider.Unregister(ctx, reg.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Retry(ctx, first[0].DeliveryID); !errors.Is(err, webhook.ErrRegistrationNotFound) {
		t.Fatal("a removed registration could still enqueue a retry")
	}
}

func waitDelivery(t *testing.T, p *Provider, ctx context.Context, registrationID, deliveryID string) webhook.Delivery {
	t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		items, err := p.GetDeliveryLog(ctx, registrationID, webhook.Page{})
		if err != nil {
			t.Fatal("could not load delivery record")
		}
		for _, item := range items {
			if item.ID == deliveryID {
				return item
			}
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("delivery did not appear in the final log")
		}
	}
}
