package activitycapture

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	httpactivity "github.com/molecule-dev/molecule/go/bonds/activity/http"
	emailcapture "github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type smsFixture struct {
	sms.Provider
	count *atomic.Int64
}

func (f smsFixture) Send(ctx context.Context, to, _ string, _ sms.Options) (sms.Result, error) {
	f.count.Add(1)
	return sms.Result{ID: "go-sms", To: to, Status: sms.Delivered}, ctx.Err()
}

type channelFixture struct {
	channel.Provider
	count *atomic.Int64
}

func (f channelFixture) SendMessage(ctx context.Context, _ string, _ channel.Outbound) (channel.SendResult, error) {
	f.count.Add(1)
	return channel.SendResult{MessageID: "go-channel"}, ctx.Err()
}

type pushFixture struct {
	pushnotifications.Provider
	count *atomic.Int64
}

func (f pushFixture) Send(ctx context.Context, _ pushnotifications.Subscription, _ pushnotifications.Payload, _ *pushnotifications.Options) (pushnotifications.Result, error) {
	f.count.Add(1)
	return pushnotifications.Result{StatusCode: http.StatusCreated}, ctx.Err()
}

var testDeliveryError = errors.New("go-webhook-delivery-failed")

type webhookFixture struct {
	webhook.Provider
	count *atomic.Int64
}

func (f webhookFixture) Dispatch(context.Context, string, any) ([]webhook.Result, error) {
	f.count.Add(1)
	return nil, testDeliveryError
}

func TestActivityCaptureSandboxAndTee(t *testing.T) {
	for _, mode := range []string{"sandbox", "tee"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			reg := new(bond.Registry)
			outbox := new(emailcapture.Provider)
			var deliveries atomic.Int64
			for _, err := range []error{
				bond.Register[emails.Transport](reg, emails.Category, outbox),
				bond.Register[channel.Provider](reg, channel.Category, channelFixture{count: &deliveries}),
				bond.Register[sms.Provider](reg, sms.Category, smsFixture{count: &deliveries}),
				bond.Register[pushnotifications.Provider](reg, pushnotifications.Category, pushFixture{count: &deliveries}),
				bond.Register[webhook.Provider](reg, webhook.Category, webhookFixture{count: &deliveries}),
			} {
				if err != nil {
					t.Fatal(err)
				}
			}
			var locks sync.Mutex
			events := make(map[activity.Type][]activity.Event)
			sink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-activity-fixture" || r.Header.Get("X-Molecule-App-Id") != "go-app" {
					t.Error("capture sink request did not carry the isolated app identity")
				}
				var item activity.Event
				if json.NewDecoder(r.Body).Decode(&item) != nil {
					t.Error("capture sink did not receive a structured event")
				}
				locks.Lock()
				events[item.Type] = append(events[item.Type], item)
				locks.Unlock()
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			defer sink.Close()
			token, appID := "go-activity-fixture", "go-app"
			cfg := Config{Mode: mode, HTTP: httpactivity.Config{URL: &sink.URL, Token: &token, AppID: &appID}}
			for range 2 {
				if err := Setup(reg, cfg); err != nil || !activity.HasSink(reg) {
					t.Fatal("activity setup lost the sink or captured a delivery twice")
				}
			}
			email, _ := bond.Get[emails.Transport](reg, emails.Category)
			if _, err := email.SendMail(ctx, emails.Message{To: []mail.Address{{Address: "go-private-person@example.invalid"}}, Text: "go-private-fixture"}); err != nil {
				t.Fatal(err)
			}
			message, _ := bond.Get[channel.Provider](reg, channel.Category)
			if _, err := message.SendMessage(ctx, "go-channel-recipient", channel.Outbound{Kind: channel.Text, Text: "go-private-channel"}); err != nil {
				t.Fatal(err)
			}
			text, _ := bond.Get[sms.Provider](reg, sms.Category)
			wantSMSStatus := sms.Sent
			if mode == "tee" {
				wantSMSStatus = sms.Delivered
			}
			result, err := text.Send(ctx, "+15550123456", "go-private-sms", sms.Options{})
			if err != nil || result.Status != wantSMSStatus {
				t.Fatal("activity capture changed the SMS transport outcome")
			}
			push, _ := bond.Get[pushnotifications.Provider](reg, pushnotifications.Category)
			if _, err := push.Send(ctx, pushnotifications.Subscription{Endpoint: "https://example.invalid/go-push", Keys: pushnotifications.Keys{P256DH: "go-fixture-p256dh", Auth: "go-fixture-auth"}},
				pushnotifications.Payload{Title: "go-private-notification"}, nil); err != nil {
				t.Fatal(err)
			}
			hook, _ := bond.Get[webhook.Provider](reg, webhook.Category)
			_, hookErr := hook.Dispatch(ctx, "go-webhook-test-event", map[string]any{"value": "go-private-webhook"})
			if mode == "tee" && !errors.Is(hookErr, testDeliveryError) || mode != "tee" && hookErr != nil {
				t.Fatal("setup changed the delegate outcome")
			}
			if mode == "tee" && (deliveries.Load() != 4 || len(outbox.Messages()) != 1) || mode == "sandbox" && (deliveries.Load() != 0 || len(outbox.Messages()) != 0) {
				t.Fatal("routing did not follow the configured sandbox or tee policy")
			}
			locks.Lock()
			defer locks.Unlock()
			for _, category := range []activity.Type{activity.Email, activity.SMS, activity.Push, activity.Webhook, activity.Channel} {
				if len(events[category]) != 1 {
					t.Fatalf("expected a single capture for %s, got %d", category, len(events[category]))
				}
				got := events[category][0]
				if got.Payload != nil || got.ID == "" || got.Timestamp == "" {
					t.Fatal("capture exposed private payloads or omitted event identity")
				}
				if mode == "sandbox" && got.Status != activity.Captured {
					t.Fatal("sandbox sent a real side effect")
				}
			}
			if mode == "tee" {
				observed := events[activity.SMS][0]
				outcome, _ := observed.Result.(map[string]any)
				if events[activity.Webhook][0].Status != activity.Failed || observed.Status != activity.Sent || outcome["status"] != string(sms.Delivered) {
					t.Fatal("tee did not distinguish a sent activity from the transport's delivered result")
				}
			}
			wire, _ := json.Marshal(events)
			if strings.Contains(string(wire), "go-private") || strings.Contains(string(wire), "go-fixture-p256dh") {
				t.Fatal("activity receipt retained private transport data")
			}
		})
	}
}

func TestActivityCaptureWithoutEndpointKeepsProvider(t *testing.T) {
	reg := new(bond.Registry)
	original := new(emailcapture.Provider)
	if err := bond.Register[emails.Transport](reg, emails.Category, original); err != nil {
		t.Fatal(err)
	}
	empty := ""
	if err := Setup(reg, Config{HTTP: httpactivity.Config{URL: &empty}}); err != nil || activity.HasSink(reg) {
		t.Fatal("unset activity configuration enabled outbound capture")
	}
	provider, _ := bond.Get[emails.Transport](reg, emails.Category)
	if provider != original {
		t.Fatal("an unset activity URL replaced the email provider")
	}
	address, token := "http://example.invalid/go-activity", "go-placeholder"
	if err := Setup(reg, Config{HTTP: httpactivity.Config{URL: &address, Token: &token}}); err == nil || activity.HasSink(reg) {
		t.Fatal("an authenticated remote plaintext endpoint reached provider setup")
	}
}
