package capture_test

import (
	"context"
	"errors"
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
