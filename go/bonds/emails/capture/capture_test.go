package capture_test

import (
	"context"
	"errors"
	"net/mail"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestCapture(t *testing.T) {
	var provider capture.Provider
	message := emails.Message{To: []mail.Address{{Address: "go-recipient@example.test"}},
		Subject: "go captured", Attachments: []emails.Attachment{{Filename: "go-test.txt", Content: []byte("original")}}}
	result, err := provider.SendMail(t.Context(), message)
	if err != nil || len(result.Accepted) != 1 || result.MessageID == "" {
		t.Fatal("capture did not report acceptance")
	}
	message.Attachments[0].Content[0] = 'X'
	first := provider.Messages()
	if len(first) != 1 || string(first[0].Attachments[0].Content) != "original" {
		t.Fatal("capture retained mutable input")
	}
	first[0].Attachments[0].Content[0] = 'Y'
	if string(provider.Messages()[0].Attachments[0].Content) != "original" {
		t.Fatal("capture exposed mutable stored data")
	}
	provider.Clear()
	if len(provider.Messages()) != 0 {
		t.Fatal("capture clear failed")
	}
}

type captureSink func(context.Context, activity.Event) error

func (fn captureSink) Record(ctx context.Context, event activity.Event) error { return fn(ctx, event) }

type captureTransport func(context.Context, emails.Message) (emails.Result, error)

func (fn captureTransport) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	return fn(ctx, message)
}

type captureAnalytics chan analytics.Event

func (captureAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (captureAnalytics) Page(context.Context, analytics.PageView) error { return nil }

func (ch captureAnalytics) Track(ctx context.Context, event analytics.Event) error {
	select {
	case ch <- event:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestCaptureReportsSanitizedFailuresWithoutChangingDelivery(t *testing.T) {
	ctx := t.Context()
	var registry bond.Registry
	metrics := make(captureAnalytics, 4)
	if err := analytics.SetProvider(&registry, metrics); err != nil {
		t.Fatal(err)
	}
	events := make(chan activity.Event, 4)
	record := func(_ context.Context, event activity.Event) error {
		events <- event
		return nil
	}
	nextEvent := func() activity.Event {
		t.Helper()
		select {
		case event := <-events:
			return event
		default:
			t.Fatal("delivery did not produce its activity event")
			return activity.Event{}
		}
	}
	if err := activity.SetSink(&registry, captureSink(record)); err != nil {
		t.Fatal(err)
	}
	message := emails.Message{To: []mail.Address{{Address: "go-to@example.test"}},
		CC: []mail.Address{{Address: "go-cc@example.test"}}, BCC: []mail.Address{{Address: "go-bcc@example.test"}},
		Subject: "go capture fixture", Text: "go test mail"}
	provider := capture.New(capture.Config{Registry: &registry})
	result, err := provider.SendMail(ctx, message)
	if err != nil || !slices.Equal(result.Accepted, []string{"go-to@example.test"}) || !strings.HasPrefix(result.MessageID, "captured-") {
		t.Fatal("configured interception changed its synthetic wire result")
	}
	if event := nextEvent(); event.Status != activity.Captured || event.Recipient != "" || event.Summary != "" || event.Payload != nil {
		t.Fatal("configured interception did not keep message data private by default")
	}
	if err := activity.SetSink(&registry, captureSink(func(ctx context.Context, event activity.Event) error {
		_ = record(ctx, event)
		panic("go private activity fixture")
	})); err != nil {
		t.Fatal(err)
	}
	var sends int
	var transportFailure error
	delegate := captureTransport(func(context.Context, emails.Message) (emails.Result, error) {
		sends++
		return emails.Result{Accepted: []string{"go-to@example.test"}, MessageID: "go-delegated"}, transportFailure
	})
	provider = capture.New(capture.Config{Registry: &registry, Delegate: delegate, IncludePayload: true})
	if result, err := provider.SendMail(ctx, message); err != nil || result.MessageID != "go-delegated" || sends != 1 {
		t.Fatal("a failed sink changed the outcome of a successful delivery")
	}
	delivered := nextEvent()
	if wire, ok := delivered.Result.(emails.Result); !ok || wire.MessageID != "go-delegated" || delivered.Status != activity.Sent {
		t.Fatal("the explicitly enabled recording did not retain the accepted result")
	}
	transportFailure = errors.New("go private transport fixture")
	if _, err := provider.SendMail(ctx, message); !errors.Is(err, transportFailure) || sends != 2 {
		t.Fatal("capture replaced the real delivery failure or attempted delivery again")
	}
	failed := nextEvent()
	failureResult, ok := failed.Result.(map[string]string)
	if failed.Status != activity.Failed || !ok || failureResult["error"] != "Email delivery failed." {
		t.Fatal("capture did not return a sanitized failure to the activity sink")
	}
	want := map[string]string{"send": "EmailDeliveryError", "record": "ActivitySinkError"}
	timeout := time.NewTimer(3 * time.Second)
	defer timeout.Stop()
	for len(want) > 0 {
		select {
		case event := <-metrics:
			operation, _ := event.Properties["operation"].(string)
			if event.Name != "bond.failure" || event.Properties["bond"] != "emails-capture" || len(event.Properties) != 3 ||
				want[operation] == "" || event.Properties["errorName"] != want[operation] {
				t.Fatal("capture telemetry disclosed event data or misclassified the failure")
			}
			delete(want, operation)
		case <-timeout.C:
			t.Fatal("capture did not record both independent failure classes")
		}
	}
}
