package capture

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
)

type sink func(context.Context, activity.Event) error

func (f sink) Record(ctx context.Context, event activity.Event) error { return f(ctx, event) }

type rejecting struct{ pushnotifications.Provider }

func (rejecting) Send(context.Context, pushnotifications.Subscription, pushnotifications.Payload, *pushnotifications.Options) (pushnotifications.Result, error) {
	return pushnotifications.Result{}, &pushnotifications.DeliveryError{Result: pushnotifications.Result{StatusCode: 410}}
}

type pushDelegate struct {
	configured *pushnotifications.VAPIDConfig
	submitted  []pushnotifications.Subscription
}

func (d *pushDelegate) Configure(config *pushnotifications.VAPIDConfig) error {
	d.configured = config
	return nil
}

func (*pushDelegate) GenerateVAPIDKeys() (pushnotifications.VAPIDKeys, error) {
	return pushnotifications.VAPIDKeys{PublicKey: "go-provider-public", PrivateKey: "go-test-private"}, nil
}

func (*pushDelegate) PublicKey() string { return "go-configured-public" }

func (*pushDelegate) FetchPublicKey(context.Context) (string, error) { return "go-fetched-public", nil }

func (d *pushDelegate) Send(_ context.Context, subscription pushnotifications.Subscription, _ pushnotifications.Payload, _ *pushnotifications.Options) (pushnotifications.Result, error) {
	d.submitted = append(d.submitted, subscription)
	if strings.HasSuffix(subscription.Endpoint, "go-dead") {
		return pushnotifications.Result{}, &pushnotifications.DeliveryError{Result: pushnotifications.Result{StatusCode: 410}}
	}
	return pushnotifications.Result{StatusCode: 202, Headers: map[string]string{}, Body: "go-accepted"}, nil
}

func (d *pushDelegate) SendMany(ctx context.Context, subscriptions []pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) []pushnotifications.BatchResult {
	return pushnotifications.SendMany(ctx, d, subscriptions, payload, options)
}

func TestCaptureConfiguredVAPIDPublicKeyLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_PUSH_CREDENTIALS") != "1" {
		t.Skip("requires the explicitly enabled configured VAPID fixture")
	}
	key := os.Getenv("VAPID_PUBLIC_KEY")
	if key == "" {
		t.Skip("configured VAPID public key is absent")
	}
	encoded, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(key, "="))
	if err != nil {
		t.Fatal("configured VAPID public key is not URL-safe Base64")
	}
	if _, err := ecdh.P256().NewPublicKey(encoded); err != nil {
		t.Fatal("configured VAPID public key is not a valid P-256 point")
	}
	provider := New(Config{})
	if published, err := provider.FetchPublicKey(t.Context()); err != nil || published != key || provider.PublicKey() != key {
		t.Fatal("capture did not expose the configured key through both methods")
	}
}

func TestPushCapturePreservesPrivatePayloadAndDeadEndpoints(t *testing.T) {
	var event activity.Event
	record := sink(func(_ context.Context, input activity.Event) error {
		event = input
		return errors.New("go-fixture capture failed")
	})
	sub := pushnotifications.Subscription{Endpoint: "https://example.com/go-private",
		Keys: pushnotifications.Keys{P256DH: "go-fixture-key", Auth: "go-fixture-auth"}}
	payload := pushnotifications.Payload{Title: "go-private-title"}
	provider := New(Config{Sink: record})
	got, err := provider.Send(t.Context(), sub, payload, nil)
	if err != nil || got.StatusCode != 201 || event.Status != activity.Captured {
		t.Fatal("intercept-only provider did not return synthetic acceptance across a capture failure")
	}
	wire, err := json.Marshal(event)
	if err != nil || strings.Contains(string(wire), "go-private") || strings.Contains(string(wire), "go-fixture-key") {
		t.Fatal("intercept-only capture exposed endpoint or notification without explicit opt-in")
	}
	if _, err := provider.GenerateVAPIDKeys(); !errors.Is(err, pushnotifications.ErrNoVAPIDKeys) {
		t.Fatal("capture returned an invalid empty VAPID pair")
	}
	provider = New(Config{Sink: record, Delegate: rejecting{}, IncludePayload: true})
	_, err = provider.Send(t.Context(), sub, payload, nil)
	if !pushnotifications.Gone(err) || event.Status != activity.Failed || event.Recipient != sub.Endpoint || event.Payload == nil {
		t.Fatal("capture changed the real delivery error or lost the requested activity fields")
	}
	wire, err = json.Marshal(event)
	if err != nil || strings.Contains(string(wire), "go-fixture-auth") {
		t.Fatal("opt-in capture disclosed the subscription authentication key")
	}
}

func TestPushCaptureDelegatesKeysAndPreservesMixedBatch(t *testing.T) {
	ctx := t.Context()
	delegate := &pushDelegate{}
	var events []activity.Event
	provider := New(Config{Delegate: delegate, Sink: sink(func(_ context.Context, item activity.Event) error {
		events = append(events, item)
		return nil
	})})
	config := &pushnotifications.VAPIDConfig{Subject: "mailto:go-operator@example.test"}
	if err := provider.Configure(config); err != nil || delegate.configured != config {
		t.Fatal("capture did not forward VAPID configuration")
	}
	if keys, err := provider.GenerateVAPIDKeys(); err != nil || keys.PublicKey != "go-provider-public" || keys.PrivateKey == "" {
		t.Fatal("capture did not preserve generated keys")
	}
	if key, err := provider.FetchPublicKey(ctx); err != nil || key != "go-fetched-public" || provider.PublicKey() != "go-configured-public" {
		t.Fatal("capture did not distinguish lookup from the locally configured key")
	}
	subs := []pushnotifications.Subscription{
		{Endpoint: "https://example.com/go-dead", Keys: pushnotifications.Keys{P256DH: "go-key", Auth: "go-auth"}},
		{Endpoint: "https://example.com/go-live", Keys: pushnotifications.Keys{P256DH: "go-key", Auth: "go-auth"}},
	}
	results := provider.SendMany(ctx, subs, pushnotifications.Payload{Title: "go-batch"}, nil)
	if len(results) != 2 || !pushnotifications.Gone(results[0].Error) || results[1].Error != nil || results[1].Result == nil ||
		results[1].Result.Body != "go-accepted" || len(events) != 2 || events[0].Status != activity.Failed || events[1].Status != activity.Sent ||
		len(delegate.submitted) != 2 || delegate.submitted[1].Keys.Auth != "go-auth" {
		t.Fatal("capture did not preserve per-subscription batch errors and outcomes")
	}
}
