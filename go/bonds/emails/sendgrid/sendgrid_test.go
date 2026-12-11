package sendgrid_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/emails/sendgrid"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type captureAnalytics struct{ events chan analytics.Event }

func (c captureAnalytics) Track(_ context.Context, event analytics.Event) error {
	c.events <- event
	return nil
}
func (captureAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (captureAnalytics) Page(context.Context, analytics.PageView) error { return nil }

func expectFailureEvent(t *testing.T, events <-chan analytics.Event, want analytics.Properties) {
	t.Helper()
	select {
	case event := <-events:
		if event.Name != "bond.failure" || !reflect.DeepEqual(event.Properties, want) {
			t.Fatalf("unexpected analytics event: got %+v want %+v", event, want)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for analytics event %+v", want)
	}
}

func baseMessage() emails.Message {
	return emails.Message{
		From:    mail.Address{Name: "Sender", Address: "sender@example.test"},
		To:      []mail.Address{{Name: "Recipient", Address: "rcpt@example.test"}},
		Subject: "SendGrid test",
		Text:    "Hello plain",
	}
}

func TestSendGridFailureTelemetryAndRedirectProtection(t *testing.T) {
	const testKey = "go-sendgrid-secret-fixture"
	var redirectCalls atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	var mode atomic.Value
	mode.Store("429")
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		switch mode.Load().(string) {
		case "429":
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, "rate limit "+testKey)
		case "500":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, "boom "+testKey)
		case "redirect":
			http.Redirect(w, r, redirectTarget.URL+"/steal", http.StatusTemporaryRedirect)
		default:
			w.WriteHeader(http.StatusAccepted)
		}
	}))
	defer server.Close()

	events := make(chan analytics.Event, 4)
	registry := &bond.Registry{}
	if err := analytics.SetProvider(registry, captureAnalytics{events: events}); err != nil {
		t.Fatal(err)
	}
	provider, err := sendgrid.New(sendgrid.Config{APIKey: testKey, BaseURL: server.URL, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}

	// HTTP 429 records SendGridHttp429 and never exposes the API key.
	_, err = provider.SendMail(t.Context(), baseMessage())
	if err == nil || strings.Contains(err.Error(), testKey) {
		t.Fatalf("expected sanitized 429 error, got %v", err)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-sendgrid", "operation": "send", "errorName": "SendGridHttp429"})

	// HTTP 500 records SendGridHttp500.
	mode.Store("500")
	if _, err := provider.SendMail(t.Context(), baseMessage()); err == nil || strings.Contains(err.Error(), testKey) {
		t.Fatalf("expected sanitized 500 error, got %v", err)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-sendgrid", "operation": "send", "errorName": "SendGridHttp500"})

	// 307 redirect is rejected without forwarding Bearer auth or message body to redirectTarget.
	mode.Store("redirect")
	if _, err := provider.SendMail(t.Context(), baseMessage()); err == nil || redirectCalls.Load() != 0 {
		t.Fatalf("redirect reached foreign origin: err=%v calls=%d", err, redirectCalls.Load())
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-sendgrid", "operation": "send", "errorName": "SendGridHttp307"})

	// Validation error (no text/html, multiline header) records SendGridError without hitting network.
	before := requests.Load()
	noBody := baseMessage()
	noBody.Text = ""
	if _, err := provider.SendMail(t.Context(), noBody); err == nil || requests.Load() != before {
		t.Fatalf("bodyless message should fail locally: err=%v", err)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-sendgrid", "operation": "send", "errorName": "SendGridError"})
}

func TestSendGridWireVariantsAndScopeProbe(t *testing.T) {
	t.Setenv("SENDGRID_TEST_MODE", "true")

	var rawBody []byte
	var scopeResp string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-sendgrid-fixture" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v3/mail/send":
			rawBody, _ = io.ReadAll(r.Body)
			// Deliberately omit X-Message-Id to verify optional header handling.
			w.WriteHeader(http.StatusAccepted)
		case "GET /v3/scopes":
			_, _ = io.WriteString(w, scopeResp)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	provider, err := sendgrid.New(sendgrid.Config{APIKey: "go-sendgrid-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}

	// HTML-only with multiple To recipients and both regular (empty content) and inline attachments.
	msg := emails.Message{
		From: mail.Address{Name: "Sender", Address: "sender@example.test"},
		To: []mail.Address{
			{Name: "One", Address: "one@example.test"},
			{Address: "two@example.test"},
		},
		Subject: "HTML & attachments",
		HTML:    "<p>Only HTML</p>",
		Attachments: []emails.Attachment{
			{Filename: "empty.txt", Content: nil, MIMEType: "text/plain"},
			{Filename: "logo.png", Content: []byte("png"), MIMEType: "image/png", ContentID: "logo-1"},
		},
	}
	result, err := provider.SendMail(t.Context(), msg)
	if err != nil || !slices.Equal(result.Accepted, []string{"one@example.test", "two@example.test"}) ||
		len(result.Rejected) != 0 || result.MessageID != "" || result.Response != "202" {
		t.Fatalf("unexpected SendGrid send result: %+v %v", result, err)
	}

	var decoded map[string]any
	if err := json.Unmarshal(rawBody, &decoded); err != nil {
		t.Fatalf("invalid SendGrid JSON body: %v", err)
	}
	// Verify SENDGRID_TEST_MODE=true enabled sandbox_mode.
	mailSettings, _ := decoded["mail_settings"].(map[string]any)
	sandboxMode, _ := mailSettings["sandbox_mode"].(map[string]any)
	if enable, _ := sandboxMode["enable"].(bool); !enable {
		t.Fatalf("SENDGRID_TEST_MODE=true did not enable sandbox_mode: %s", rawBody)
	}
	// Verify attachments: nil content encoded as empty string "" (never JSON null) and disposition set properly.
	atts, _ := decoded["attachments"].([]any)
	if len(atts) != 2 {
		t.Fatalf("expected 2 attachments, got %s", rawBody)
	}
	first := atts[0].(map[string]any)
	second := atts[1].(map[string]any)
	if content, ok := first["content"].(string); !ok || content != "" || first["disposition"] != "attachment" {
		t.Fatalf("empty attachment did not encode as empty base64 string: %+v", first)
	}
	if second["disposition"] != "inline" || second["content_id"] != "logo-1" {
		t.Fatalf("inline attachment metadata mismatch: %+v", second)
	}
	// Verify content has only text/html and omits cc/bcc from personalizations.
	contents, _ := decoded["content"].([]any)
	if len(contents) != 1 || contents[0].(map[string]any)["type"] != "text/html" {
		t.Fatalf("expected single text/html content entry: %s", rawBody)
	}
	pers := decoded["personalizations"].([]any)[0].(map[string]any)
	if _, hasCC := pers["cc"]; hasCC {
		t.Fatalf("unexpected cc field when empty: %s", rawBody)
	}

	// Probe rejects malformed scopes JSON and passes when mail.send is present.
	scopeResp = `{}`
	if err := provider.Probe(t.Context()); err == nil {
		t.Fatal("Probe accepted response missing scopes array")
	}
	scopeResp = `{"scopes":["mail.send","stats.read"]}`
	if err := provider.Probe(t.Context()); err != nil {
		t.Fatalf("Probe failed with mail.send scope: %v", err)
	}

	// Multiline API key rejected.
	if _, err := sendgrid.New(sendgrid.Config{APIKey: "go-key\r\nBad: 1", BaseURL: server.URL}); err == nil {
		t.Fatal("multiline SendGrid API key was accepted")
	}

	// SecretDefinitions contract.
	defs := sendgrid.SecretDefinitions()
	if len(defs) != 1 || defs[0].Key != "SENDGRID_API_KEY" || defs[0].Required == nil || !*defs[0].Required ||
		defs[0].HelpURL != "https://app.sendgrid.com/settings/api_keys" {
		t.Fatalf("unexpected SendGrid secret definitions: %+v", defs)
	}
}
