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
	if message == "go-error" {
		return sms.Result{}, errors.New("go-fixture-sensitive-message")
	}
	return sms.Result{ID: "go-real", Status: sms.Failed, To: to}, nil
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
	p = New(Config{Sink: sink, Delegate: rejecting{}, IncludePayload: true})
	out := p.SendBulk(t.Context(), []sms.Message{{To: recipient, Message: "go-rejected"}, {To: recipient, Message: "go-error"}})
	if out.Failed != 2 || events[1].Status != activity.Failed || events[2].Status != activity.Failed ||
		events[1].Recipient != recipient || events[1].Payload == nil {
		t.Fatal("capture did not preserve delegate rejection, thrown error and requested payload")
	}
}
