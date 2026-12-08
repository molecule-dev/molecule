package capture_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/webhook/capture"
	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/webhook"
)

type sinkFunc func(context.Context, activity.Event) error

func (fn sinkFunc) Record(ctx context.Context, event activity.Event) error { return fn(ctx, event) }

type dispatchOnly struct {
	webhook.Provider
	err error
}

type lifecycleDelegate struct {
	webhook.Provider
	removed string
	page    webhook.Page
}

func (*lifecycleDelegate) Register(_ context.Context, address string, events []string, options webhook.Options) (webhook.Registration, error) {
	return webhook.Registration{ID: "go-webhook", URL: address, Events: events, Secret: options.Secret, Active: true}, nil
}

func (d *lifecycleDelegate) Unregister(_ context.Context, id string) error {
	d.removed = id
	return nil
}

func (*lifecycleDelegate) List(context.Context) ([]webhook.Registration, error) {
	return []webhook.Registration{{ID: "go-webhook"}}, nil
}

func (d *lifecycleDelegate) GetDeliveryLog(_ context.Context, id string, page webhook.Page) ([]webhook.Delivery, error) {
	d.page = page
	return []webhook.Delivery{{ID: "go-delivery", WebhookID: id}}, nil
}

func (*lifecycleDelegate) Retry(_ context.Context, id string) (webhook.Result, error) {
	return webhook.Result{DeliveryID: id, WebhookID: "go-webhook", Status: 202, Success: true, DurationMS: 1}, nil
}

func TestWebhookCaptureRegistrationAndRetry(t *testing.T) {
	const endpoint = "https://example.com/go-hook"
	ctx := t.Context()
	intercept := capture.New(capture.Config{})
	input := []string{"go-report.ready"}
	registered, err := intercept.Register(ctx, endpoint, input, webhook.Options{Secret: "go-synthetic-secret"})
	if err != nil || !strings.HasPrefix(registered.ID, "captured-") || registered.URL != endpoint || !registered.Active || registered.CreatedAt.IsZero() ||
		registered.Secret != "go-synthetic-secret" || len(registered.Events) != 1 {
		t.Fatal("intercept-only registration did not return the synthetic contract")
	}
	input[0] = "go-mutated"
	if registered.Events[0] != "go-report.ready" {
		t.Fatal("capture registration retained mutable event options")
	}
	if registered, err := intercept.List(ctx); err != nil || registered == nil || len(registered) != 0 {
		t.Fatal("intercept-only listing persisted a synthetic registration")
	}
	if deliveries, err := intercept.GetDeliveryLog(ctx, registered.ID, webhook.Page{}); err != nil || deliveries == nil || len(deliveries) != 0 {
		t.Fatal("intercept-only log did not return an empty list")
	}
	if receipt, err := intercept.Retry(ctx, "go-delivery"); err != nil || receipt.DeliveryID != "go-delivery" || !receipt.Success ||
		receipt.Status != 200 || receipt.DurationMS != 0 || !strings.HasPrefix(receipt.WebhookID, "captured-") {
		t.Fatal("intercept-only retry did not return a synthetic receipt")
	}
	if err := intercept.Unregister(ctx, registered.ID); err != nil {
		t.Fatal("intercept-only removal was not idempotent")
	}
	delegate := &lifecycleDelegate{}
	tee := capture.New(capture.Config{Delegate: delegate})
	registered, err = tee.Register(ctx, endpoint, input, webhook.Options{})
	if err != nil || registered.ID != "go-webhook" || registered.URL != endpoint {
		t.Fatal("registration did not preserve the delegate result")
	}
	if list, err := tee.List(ctx); err != nil || len(list) != 1 || list[0].ID != registered.ID {
		t.Fatal("listing did not preserve the delegated registration")
	}
	page := webhook.Page{Limit: 3, Offset: 5}
	if deliveries, err := tee.GetDeliveryLog(ctx, registered.ID, page); err != nil || len(deliveries) != 1 || deliveries[0].WebhookID != registered.ID || delegate.page != page {
		t.Fatal("delivery listing did not forward the query or preserve results")
	}
	if receipt, err := tee.Retry(ctx, "go-delivery"); err != nil || receipt.Status != 202 || receipt.DeliveryID != "go-delivery" || receipt.DurationMS != 1 {
		t.Fatal("retry did not preserve the real delivery outcome")
	}
	if err := tee.Unregister(ctx, registered.ID); err != nil || delegate.removed != registered.ID {
		t.Fatal("unregistration did not forward the registration identifier")
	}
}

func (d dispatchOnly) Dispatch(context.Context, string, any) ([]webhook.Result, error) {
	if d.err != nil {
		return nil, d.err
	}
	return []webhook.Result{{Success: true, Status: 202, DeliveryID: "go-delegated-delivery"}}, nil
}

func TestWebhookCapturePreservesDispatch(t *testing.T) {
	var events []activity.Event
	sink := sinkFunc(func(_ context.Context, event activity.Event) error {
		events = append(events, event)
		panic("test sink private exception")
	})
	payload := map[string]string{"id": "go-fixture"}
	intercept := capture.New(capture.Config{Sink: sink})
	result, err := intercept.Dispatch(t.Context(), "go-intercepted", payload)
	if err != nil || len(result) != 1 || !result[0].Success || result[0].Status != 200 ||
		len(events) != 1 || events[0].Status != activity.Captured || events[0].Payload != nil {
		t.Fatal("capture did not preserve synthetic delivery or safely contain sink failure")
	}
	delegate := capture.New(capture.Config{Sink: sink, Delegate: dispatchOnly{}, IncludePayload: true})
	result, err = delegate.Dispatch(t.Context(), "go-delegate", payload)
	if err != nil || len(result) != 1 || result[0].DeliveryID != "go-delegated-delivery" ||
		len(events) != 2 || events[1].Status != activity.Sent || events[1].Payload == nil {
		t.Fatal("tee changed the delegate's result or omitted an opt-in payload")
	}
	failure := errors.New("private delegate error")
	failing := capture.New(capture.Config{Sink: sink, Delegate: dispatchOnly{err: failure}})
	if _, err := failing.Dispatch(t.Context(), "go-delegate-error", payload); !errors.Is(err, failure) ||
		len(events) != 3 || events[2].Status != activity.Failed || events[2].Result.(map[string]string)["error"] == failure.Error() {
		t.Fatal("capture masked the delegate error or included its private diagnostic")
	}
}
