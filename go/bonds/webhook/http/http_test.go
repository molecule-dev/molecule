package webhookhttp

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/webhook"
)

type localSender struct{ client *http.Client }

func (s localSender) Validate(string) error { return nil }
func (s localSender) Post(ctx context.Context, address string, header http.Header, payload []byte) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, address, bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	req.Header = header
	response, err := s.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	return response.StatusCode, nil
}

func TestWebhookHTTPRetriesAndHistory(t *testing.T) {
	var requests atomic.Int32
	keys := make(chan string, 3)
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, err := io.ReadAll(r.Body)
		if err != nil || r.URL.Path != "/go-webhook" || r.Header.Get("X-Webhook-Event") != "go-invoice" ||
			r.Header.Get("X-Go-Fixture") != "test" ||
			!webhook.Verify(payload, []byte("go-test-signing-key"), r.Header.Get("X-Go-Signature")) {
			t.Error("webhook payload or canonical signing headers changed")
		}
		keys <- r.Header.Get("X-Webhook-Delivery-Id")
		if requests.Add(1) == 1 {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
	}))
	defer stub.Close()
	provider, err := newProvider(Config{RetryDelay: time.Millisecond, SignatureHeader: "X-Go-Signature", MaxLog: 4}, localSender{stub.Client()})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	ctx := t.Context()
	if _, err := provider.Register(ctx, stub.URL, []string{"go-invoice"}, webhook.Options{Headers: http.Header{"X-Go-Signature": {"override"}}}); err == nil {
		t.Fatal("custom header could replace the trusted signature")
	}
	retries := 1
	events := []string{"go-invoice"}
	reg, err := provider.Register(ctx, stub.URL+"/go-webhook", events, webhook.Options{
		Secret: "go-test-signing-key", RetryCount: &retries, Headers: http.Header{"X-Go-Fixture": {"test"}},
	})
	if err != nil || !reg.Active {
		t.Fatalf("register: %v", err)
	}
	events[0], reg.Events[0] = "go-mutation", "go-other-mutation"
	if none, err := provider.Dispatch(ctx, "go-mutation", nil); err != nil || len(none) != 0 {
		t.Fatal("registration event changed after caller mutated the source slice")
	}
	actual, err := provider.Dispatch(ctx, "go-invoice", map[string]string{"id": "go-fixture"})
	if err != nil || len(actual) != 1 || !actual[0].Success || actual[0].Status != 204 {
		t.Fatal("final delivery did not report the successful retry")
	}
	log, err := provider.GetDeliveryLog(ctx, reg.ID, webhook.Page{Limit: 2})
	if err != nil || len(log) != 2 || !log[0].Success || log[1].Status != 503 || log[0].ID == log[1].ID {
		t.Fatal("webhook delivery history did not retain both attempts")
	}
	failedID := log[1].ID
	log[1].Payload[0] = 'x'
	retried, err := provider.Retry(ctx, failedID)
	if err != nil || !retried.Success || retried.DeliveryID == failedID || requests.Load() != 3 {
		t.Fatal("manual retry did not deliver the stored independent payload")
	}
	first, second, manual := <-keys, <-keys, <-keys
	if first == "" || first != second || first != manual {
		t.Fatal("automatic and manual retries did not share an idempotency key")
	}
	if err := provider.Unregister(ctx, reg.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Retry(ctx, failedID); !errors.Is(err, webhook.ErrRegistrationNotFound) {
		t.Fatal("removed webhook could still be retried")
	}
	if _, err := provider.Dispatch(ctx, "go-invoice", strings.Repeat("x", 65<<10)); err == nil {
		t.Fatal("oversized webhook payload was accepted")
	}
}
