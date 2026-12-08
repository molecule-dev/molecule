package capture

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/channel"
)

type channelDelegate struct{ failure error }

func (channelDelegate) Name() string { return "go-channel" }

func (d channelDelegate) SendMessage(context.Context, string, channel.Outbound) (channel.SendResult, error) {
	return channel.SendResult{MessageID: "go-message"}, d.failure
}

func (channelDelegate) VerifyWebhookSignature(http.Header, []byte) bool { return true }

func (channelDelegate) ParseInbound(raw []byte) (channel.Inbound, error) {
	return channel.Inbound{From: "go-sender", Channel: "go-channel", Payload: json.RawMessage(raw)}, nil
}

func (channelDelegate) ListSupportedFeatures() channel.Features {
	return channel.Features{Text: true, SignedWebhooks: true}
}

type eventSink func(context.Context, activity.Event) error

func (s eventSink) Record(ctx context.Context, event activity.Event) error { return s(ctx, event) }

func TestChannelCaptureInboundAndDelegatedOutcome(t *testing.T) {
	ctx := t.Context()
	raw := []byte(`{"message":"go-inbound"}`)
	intercept := New(Config{})
	if intercept.Name() != "capture" || intercept.VerifyWebhookSignature(nil, raw) ||
		intercept.ListSupportedFeatures() != (channel.Features{Text: true, Buttons: true, Attachments: true, Threads: true}) {
		t.Fatal("intercept-only capture advertised the wrong provider capabilities")
	}
	parsed, err := intercept.ParseInbound(raw)
	payload, isJSON := parsed.Payload.(json.RawMessage)
	if err != nil || parsed.Channel != "capture" || parsed.From != "" || parsed.ReceivedAt.IsZero() || !isJSON || string(payload) != string(raw) {
		t.Fatal("intercept-only inbound parsing lost its contract fields")
	}
	if _, err := channel.DecodeVerified(intercept, nil, raw); !errors.Is(err, channel.ErrUnauthorized) {
		t.Fatal("an unsigned inbound capture passed verification")
	}
	var events []activity.Event
	sink := eventSink(func(_ context.Context, event activity.Event) error {
		events = append(events, event)
		return errors.New("go capture fixture sink failure")
	})
	delegate := channelDelegate{}
	tee := New(Config{Delegate: delegate, Sink: sink, IncludePayload: true})
	if tee.Name() != delegate.Name() || !tee.VerifyWebhookSignature(nil, raw) || tee.ListSupportedFeatures() != delegate.ListSupportedFeatures() {
		t.Fatal("tee did not preserve the delegate capabilities")
	}
	if parsed, err := tee.ParseInbound(raw); err != nil || parsed.From != "go-sender" || parsed.Channel != delegate.Name() {
		t.Fatal("tee did not preserve parsed inbound identity")
	}
	message := channel.Outbound{Kind: channel.Text, Text: "go-test"}
	if sent, err := tee.SendMessage(ctx, "go-recipient", message); err != nil || sent.MessageID != "go-message" || len(events) != 1 ||
		events[0].Status != activity.Sent || events[0].Recipient != "go-recipient" || events[0].Payload == nil {
		t.Fatal("capture changed a successful delegate delivery")
	}
	failure := errors.New("go private channel response fixture")
	tee = New(Config{Delegate: channelDelegate{failure: failure}, Sink: sink})
	if _, err := tee.SendMessage(ctx, "go-recipient", message); !errors.Is(err, failure) || len(events) != 2 || events[1].Status != activity.Failed {
		t.Fatal("capture changed the underlying channel failure")
	}
	if wire, err := json.Marshal(events[1]); err != nil || strings.Contains(string(wire), failure.Error()) || strings.Contains(string(wire), "go-recipient") {
		t.Fatal("the observed channel failure exposed private data")
	}
}
