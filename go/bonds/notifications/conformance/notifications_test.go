package conformance_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/notifications/slack"
	notifywebhook "github.com/molecule-dev/molecule/go/bonds/notifications/webhook"
	"github.com/molecule-dev/molecule/go/core/notifications"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestNotificationWebhookProtocol(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/go-notifications/" || r.URL.Query().Get("scope") != "go-fixture" {
			t.Error("webhook used the wrong method or endpoint")
		}
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error("could not read webhook payload")
		}
		signature := r.Header.Get("X-Signature-256")
		if !strings.HasPrefix(signature, "sha256=") || !webhook.Verify(raw, []byte("go-fixture-signing-key"), strings.TrimPrefix(signature, "sha256=")) {
			t.Error("webhook signature did not authenticate the transmitted payload")
		}
		var event struct {
			Subject, Body, Timestamp string
			Metadata                 map[string]any
		}
		if err := json.Unmarshal(raw, &event); err != nil || event.Subject != "go-fixture" || event.Body != "go-body" ||
			event.Timestamp != "2026-12-07T10:00:00.000Z" || event.Metadata["subject"] != "go-extra" {
			t.Error("webhook canonical fields were not kept separate from metadata")
		}
		http.Error(w, "provider private body", 429)
	}))
	defer stub.Close()
	provider, err := notifywebhook.New(notifywebhook.Config{URL: stub.URL + "/go-notifications/?scope=go-fixture", Secret: "go-fixture-signing-key",
		Clock: func() time.Time { return time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatal(err)
	}
	result := provider.Send(t.Context(), notifications.Notification{Subject: "go-fixture", Body: "go-body", Metadata: map[string]any{"subject": "go-extra"}})
	if result.Success || result.Error != "Webhook returned HTTP 429" {
		t.Fatal("notification webhook hid the rejection or included the provider body")
	}
}

func TestNotificationWebhookSecretBootstrapAndRedirectScope(t *testing.T) {
	t.Setenv("NOTIFICATIONS_WEBHOOK_URL", "")
	t.Setenv("NOTIFICATIONS_WEBHOOK_SECRET", "")
	disabled, err := notifywebhook.NewFromSecrets(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if result := disabled.Send(t.Context(), notifications.Notification{}); result.Success || result.Error != "Webhook URL not configured." {
		t.Fatal("the unconfigured provider did not reject the notification")
	}
	definitions := notifywebhook.SecretDefinitions()
	if len(definitions) != 2 || definitions[0].Key != "NOTIFICATIONS_WEBHOOK_URL" ||
		definitions[1].Key != "NOTIFICATIONS_WEBHOOK_SECRET" || definitions[1].Required == nil || *definitions[1].Required {
		t.Fatal("bootstrap metadata does not describe the URL and optional signing key")
	}
	var redirects atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { redirects.Add(1) }))
	defer destination.Close()
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, err := io.ReadAll(r.Body)
		if err != nil || !strings.HasPrefix(string(payload), `{"subject":"go-<subject>","body":"body & text","timestamp":"`) ||
			strings.Contains(string(payload), `"metadata"`) || !json.Valid(payload) {
			t.Error("unsigned envelope did not preserve its wire fields")
		}
		if r.Header.Get("X-Signature-256") != "" {
			t.Error("an unsigned notification unexpectedly had a signature")
		}
		if r.URL.Path == "/go-redirect" {
			http.Redirect(w, r, destination.URL+"/go-no-delivery", http.StatusTemporaryRedirect)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer relay.Close()
	event := notifications.Notification{Subject: "go-<subject>", Body: "body & text"}
	t.Setenv("NOTIFICATIONS_WEBHOOK_URL", relay.URL+"/go-success")
	success, err := notifywebhook.NewFromSecrets(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if result := success.Send(t.Context(), event); !result.Success {
		t.Fatal(result.Error)
	}
	t.Setenv("NOTIFICATIONS_WEBHOOK_URL", relay.URL+"/go-redirect")
	rejected, err := notifywebhook.NewFromSecrets(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if result := rejected.Send(t.Context(), event); result.Success || result.Error != "Webhook returned HTTP 307" || redirects.Load() != 0 {
		t.Fatal("a notification escaped its configured endpoint")
	}
}

func TestSlackNotificationProtocol(t *testing.T) {
	t.Setenv("NOTIFICATIONS_SLACK_WEBHOOK_URL", "")
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct{ Text string }
		if r.Method != "POST" || r.URL.Path != "/go-slack/" || json.NewDecoder(r.Body).Decode(&payload) != nil ||
			payload.Text != "*go-fixture*\ngo-body" {
			t.Error("Slack incoming webhook payload changed")
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer stub.Close()
	provider, err := slack.New(slack.Config{WebhookURL: stub.URL + "/go-slack/"})
	if err != nil {
		t.Fatal(err)
	}
	if result := provider.Send(t.Context(), notifications.Notification{Subject: "go-fixture", Body: "go-body"}); !result.Success {
		t.Fatal(result.Error)
	}
	unset, err := slack.New(slack.Config{})
	if err != nil || unset.Send(t.Context(), notifications.Notification{}).Success {
		t.Fatal("an unconfigured Slack observer claimed success")
	}
}

func TestSlackNotificationConfigurationAndRedirectScope(t *testing.T) {
	const hookToken = "go-synthetic-webhook-credential"
	var escaped atomic.Int64
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/go-slack/" + hookToken:
			http.Redirect(w, r, "/go-sibling", http.StatusTemporaryRedirect)
		case "/go-sibling":
			escaped.Add(1)
		case "/go-explicit":
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Error("unexpected Slack webhook path")
		}
	}))
	t.Cleanup(stub.Close)
	definitions := slack.SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "NOTIFICATIONS_SLACK_WEBHOOK_URL" || definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("Slack webhook binding is missing from the secret metadata")
	}
	t.Setenv("NOTIFICATIONS_SLACK_WEBHOOK_URL", stub.URL+"/go-slack/"+hookToken)
	provider, err := slack.New(slack.Config{})
	if err != nil {
		t.Fatal("Slack could not initialize with its configured environment binding")
	}
	event := notifications.Notification{Subject: "go-redirect-fixture", Body: "go-body"}
	if result := provider.Send(t.Context(), event); result.Success || result.Error != "Slack returned HTTP 307" || escaped.Load() != 0 {
		t.Fatal("Slack notification was redirected to a sibling endpoint or lost the upstream status")
	}
	configuration := slack.Config{WebhookURL: stub.URL + "/go-explicit?secret=" + hookToken}
	provider, err = slack.New(configuration)
	if err != nil || !provider.Send(t.Context(), event).Success {
		t.Fatal("Slack explicit configuration did not take precedence over the environment")
	}
	encoded, err := json.Marshal(configuration)
	if err != nil || strings.Contains(string(encoded), hookToken) || strings.Contains(fmt.Sprintf("%#v %#v", configuration, provider), hookToken) {
		t.Fatal("Slack webhook credentials were exposed through formatting or JSON")
	}
}

type channel struct {
	name string
	send func(context.Context, notifications.Notification) notifications.Result
}

func (c channel) Name() string { return c.name }
func (c channel) Send(ctx context.Context, payload notifications.Notification) notifications.Result {
	return c.send(ctx, payload)
}

func TestNotificationFanOut(t *testing.T) {
	registry := new(bond.Registry)
	finished := make(chan struct{})
	first := channel{"go-first", func(ctx context.Context, _ notifications.Notification) notifications.Result {
		select {
		case <-finished:
			return notifications.Result{Success: true}
		case <-ctx.Done():
			return notifications.Result{Error: "first channel timed out"}
		}
	}}
	second := channel{"go-second", func(context.Context, notifications.Notification) notifications.Result {
		close(finished)
		panic("provider private failure")
	}}
	for _, provider := range []channel{first, second} {
		if err := bond.RegisterNamed[notifications.Provider](registry, notifications.Category, provider.Name(), provider); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	results, err := notifications.NotifyAll(ctx, registry, notifications.Notification{Subject: "go-fanout"}, nil)
	if err != nil || len(results) != 2 || !results[0].Success || results[0].Channel != first.Name() ||
		results[1].Success || results[1].Channel != second.Name() || results[1].Error == "" ||
		strings.Contains(results[1].Error, "private") || results[0].SentAt != results[1].SentAt {
		t.Fatal("notification dispatch was not concurrent, ordered, or isolated from channel failure")
	}
	registry.RemoveNamed(notifications.Category, first.Name())
	if err := bond.RegisterNamed[notifications.Provider](registry, notifications.Category, first.Name(), first); err != nil {
		t.Fatal(err)
	}
	snapshot, err := bond.NamedList[notifications.Provider](registry, notifications.Category)
	if err != nil || len(snapshot) != 2 || snapshot[0].Name != second.Name() || snapshot[1].Name != first.Name() {
		t.Fatal("removed and re-registered notification changed another provider's position")
	}
	registry.Clear(notifications.Category)
	results, err = notifications.NotifyAll(t.Context(), registry, notifications.Notification{}, nil)
	if err != nil || results == nil || len(results) != 0 {
		t.Fatal("empty notification registry did not return an empty result")
	}
}

func TestNotificationsVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_NOTIFICATION_VENDOR") != "1" {
		t.Skip("live sandbox notifications are opt-in")
	}
	event := notifications.Notification{Subject: fmt.Sprintf("go-notification-%d", time.Now().UnixNano()),
		Body: "go-backend isolated notification contract fixture", Metadata: map[string]any{"fixture": "go-backend-contract"},
	}
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	t.Run("webhook", func(t *testing.T) {
		if os.Getenv("NOTIFICATIONS_WEBHOOK_URL") == "" {
			t.Skip("configured sandbox webhook is absent")
		}
		provider, err := notifywebhook.NewFromSecrets(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		if result := provider.Send(ctx, event); !result.Success {
			t.Fatal(result.Error)
		}
	})
	t.Run("slack", func(t *testing.T) {
		destination := os.Getenv("NOTIFICATIONS_SLACK_WEBHOOK_URL")
		if destination == "" {
			t.Skip("configured sandbox Slack webhook is absent")
		}
		provider, err := slack.New(slack.Config{WebhookURL: destination})
		if err != nil {
			t.Fatal(err)
		}
		if result := provider.Send(ctx, event); !result.Success {
			t.Fatal(result.Error)
		}
	})
}
