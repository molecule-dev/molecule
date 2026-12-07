package queue

import (
	"context"
	"errors"
	"net/http"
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
