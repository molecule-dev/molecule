package capture

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/sms"
)

type sinkFunc func(context.Context, activity.Event) error

func (f sinkFunc) Record(ctx context.Context, event activity.Event) error { return f(ctx, event) }

type rejecting struct{ sms.Provider }

func (rejecting) Send(_ context.Context, to, message string, _ sms.Options) (sms.Result, error) {
	switch message {
	case "go-error":
		return sms.Result{}, errors.New("go-fixture-sensitive-message")
	case "go-delivered":
		return sms.Result{ID: "go-delivered-id", Status: sms.Delivered, To: to}, nil
	default:
		return sms.Result{ID: "go-real", Status: sms.Failed, To: to}, nil
	}
}

func (rejecting) GetStatus(_ context.Context, id string) (sms.Delivery, error) {
	return sms.Delivery{ID: id, Status: sms.Delivered}, nil
}

func TestSMSCaptureKeepsDeliveryOutcomeAndPayloadPrivate(t *testing.T) {
	var events []activity.Event
	sink := sinkFunc(func(_ context.Context, event activity.Event) error {
		events = append(events, event)
		return errors.New("go-fixture sink failure")
	})
	const recipient = "+15005550006"
	p := New(Config{Sink: sink})
	passed, err := p.Send(t.Context(), recipient, "go-body", sms.Options{})
	if err != nil || passed.Status != sms.Sent || !strings.HasPrefix(passed.ID, "captured-") || events[0].Status != activity.Captured {
		t.Fatal("capture mode did not intercept message or preserve the receipt across sink failure")
	}
	encoded, err := json.Marshal(events[0])
	if err != nil || strings.Contains(string(encoded), recipient) || strings.Contains(string(encoded), "go-body") {
		t.Fatal("capture exposed private SMS payload without explicit opt-in")
	}
	if status, err := p.GetStatus(t.Context(), passed.ID); err != nil || status.ID != passed.ID || status.Status != sms.Sent {
		t.Fatal("intercepted status did not preserve its synthetic identity")
	}
	p = New(Config{Sink: sink, Delegate: rejecting{}, IncludePayload: true})
	out := p.SendBulk(t.Context(), []sms.Message{
		{To: recipient, Message: "go-rejected"}, {To: recipient, Message: "go-error"}, {To: recipient, Message: "go-delivered"},
	})
	if out.Total != 3 || out.Failed != 2 || out.Successful != 1 || len(events) != 4 || events[1].Status != activity.Failed ||
		events[2].Status != activity.Failed || events[3].Status != activity.Sent || events[1].Recipient != recipient || events[1].Payload == nil ||
		out.Results[1].ID != "" || out.Results[2].Status != sms.Delivered {
		t.Fatal("capture did not preserve delegate rejection, thrown error and requested payload")
	}
	if status, err := p.GetStatus(t.Context(), "go-real"); err != nil || status.ID != "go-real" || status.Status != sms.Delivered {
		t.Fatal("delegated status lookup changed the transport outcome")
	}
}
