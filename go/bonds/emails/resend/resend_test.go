package resend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestResendWireContractAndLateEnvironment(t *testing.T) {
	var calls atomic.Int64
	const key = "go-synthetic-resend"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body Request
		if r.Method != http.MethodPost || r.URL.Path != "/emails" || r.Header.Get("Authorization") != "Bearer "+key ||
			json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("Resend request did not match endpoint, bearer or JSON contract")
		}
		if body.From != "Go Sender <go-sender@example.invalid>" || len(body.To) != 1 || body.To[0] != `"Go, Recipient" <go-recipient@example.invalid>` ||
			len(body.CC) != 1 || len(body.BCC) != 1 || body.ReplyTo != "go-reply@example.invalid" ||
			body.Subject != "go-subject" || body.Text != "go-text" || body.HTML != "<p>go-text</p>" ||
			len(body.Attachments) != 1 || string(body.Attachments[0].Content) != "go-data" ||
			body.Attachments[0].ContentType != "text/plain" || body.Attachments[0].ContentID != "go-inline" {
			t.Error("Resend request lost address formatting, visibility, content or attachments")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"go-resend-delivery"}`))
	}))
	defer server.Close()
	t.Setenv(KeyName, "")
	t.Setenv(SenderName, "")
	t.Setenv(BaseURLName, "")
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	message := emails.Message{
		To:      []mail.Address{{Name: "Go,\r\nRecipient", Address: "go-recipient@example.invalid"}},
		CC:      []mail.Address{{Address: "go-copy@example.invalid"}},
		BCC:     []mail.Address{{Address: "go-blind@example.invalid"}},
		ReplyTo: &mail.Address{Address: "go-reply@example.invalid"},
		Subject: "go-subject", Text: "go-text", HTML: "<p>go-text</p>",
		Attachments: []emails.Attachment{{Filename: "go-note.txt", Content: []byte("go-data"), MIMEType: "text/plain", ContentID: "go-inline"}},
	}
	if _, err := provider.SendMail(t.Context(), message); err == nil || !strings.Contains(err.Error(), KeyName) {
		t.Fatal("missing Resend key did not return a configuration error")
	}
	t.Setenv(KeyName, key)
	t.Setenv(BaseURLName, server.URL+"/")
	if _, err := provider.SendMail(t.Context(), message); err == nil || !strings.Contains(err.Error(), SenderName) {
		t.Fatal("missing sender did not return a configuration error")
	}
	t.Setenv(SenderName, "Go Sender <go-sender@example.invalid>")
	result, err := provider.SendMail(t.Context(), message)
	if err != nil || result.MessageID != "go-resend-delivery" || result.Response != "201" ||
		len(result.Accepted) != 1 || result.Accepted[0] != message.To[0].Address || len(result.Rejected) != 0 ||
		calls.Load() != 1 || message.To[0].Name != "Go,\r\nRecipient" {
		t.Fatalf("Resend acceptance or late configuration did not match: %v", err)
	}
}

func TestResendNoRetryAndSanitizedVendorError(t *testing.T) {
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"name":"rate_limit_exceeded","message":"go-sensitive-vendor-diagnostic"}`))
	}))
	defer server.Close()
	provider, err := New(Config{APIKey: "go-synthetic-resend", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	message := emails.Message{From: mail.Address{Address: "go-sender@example.invalid"}, To: []mail.Address{{Address: "go-to@example.invalid"}}, Text: "go-body"}
	_, err = provider.SendMail(t.Context(), message)
	var failed *APIError
	if !errors.As(err, &failed) || failed.Status != 429 || failed.Code != "rate_limit_exceeded" ||
		strings.Contains(err.Error(), "go-sensitive-vendor-diagnostic") || requests.Load() != 1 {
		t.Fatal("Resend error lost classification, leaked the provider message or retried a delivery")
	}
	message.Subject = "go-invalid\r\nheader"
	if _, err := provider.SendMail(t.Context(), message); err == nil || requests.Load() != 1 {
		t.Fatal("invalid headers reached the provider")
	}
	if _, err := provider.Send(t.Context(), Request{From: "go-sender\r\nfoo@example.invalid"}); err == nil || requests.Load() != 1 {
		t.Fatal("raw request bypassed the header guard")
	}
}

func TestResendScopesCredentialsToTheConfiguredEndpoint(t *testing.T) {
	var followed, delivered atomic.Int32
	const ambientKey = "go-configured-resend"
	const explicitKey = "go-other-resend-fixture"
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer "+explicitKey {
			delivered.Add(1)
		} else {
			followed.Add(1)
		}
		_, _ = w.Write([]byte(`{"id":"go-explicit-delivery"}`))
	}))
	defer other.Close()
	configured := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+ambientKey {
			t.Error("deployment endpoint did not receive its configured credential")
		}
		http.Redirect(w, r, other.URL+"/emails", http.StatusTemporaryRedirect)
	}))
	defer configured.Close()
	t.Setenv(KeyName, ambientKey)
	t.Setenv(BaseURLName, configured.URL+"/")
	input := Request{From: "go-sender@example.invalid", To: []string{"go-recipient@example.invalid"}, Subject: "go-scope-fixture", Text: "Go local fixture"}
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	var redirected *APIError
	if _, err := provider.Send(t.Context(), input); !errors.As(err, &redirected) || redirected.Status != http.StatusTemporaryRedirect || followed.Load() != 0 {
		t.Fatal("the configured provider followed an authenticated redirect")
	}
	client, err := nethttp.New(nethttp.Config{BaseURL: configured.URL})
	if err != nil {
		t.Fatal(err)
	}
	for _, options := range []Config{{BaseURL: other.URL}, {HTTP: client}} {
		provider, err := New(options)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := provider.Send(t.Context(), input); err == nil || !strings.Contains(err.Error(), KeyName) || followed.Load() != 0 {
			t.Fatal("ambient authority reached a caller-supplied endpoint or transport")
		}
	}
	options := Config{BaseURL: other.URL, APIKey: explicitKey}
	serialized, err := json.Marshal(options)
	if err != nil || strings.Contains(string(serialized), explicitKey) || strings.Contains(fmt.Sprintf("%v %#v", options, options), explicitKey) {
		t.Fatal("provider diagnostics exposed the API key")
	}
	provider, err = New(options)
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Send(t.Context(), input)
	if err != nil || result.ID != "go-explicit-delivery" || delivered.Load() != 1 || followed.Load() != 0 {
		t.Fatal("an explicit endpoint could not use its own credential")
	}
}

func TestResendRawSendAndUntypedSuccess(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		var sent Request
		if r.Method != http.MethodPost || r.URL.Path != "/emails" || json.NewDecoder(r.Body).Decode(&sent) != nil ||
			sent.Subject != "go-raw-wire" || len(sent.To) != 1 || sent.To[0] != "go-recipient@example.invalid" {
			t.Error("raw send changed the supplied request contract")
		}
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte("Go queued with no message identity"))
	}))
	defer server.Close()
	provider, err := New(Config{APIKey: "go-fixture-key", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	input := Request{From: "go-sender@example.invalid", To: []string{"go-recipient@example.invalid"}, Subject: "go-raw-wire", Text: "Go fixture"}
	accepted, err := provider.Send(t.Context(), input)
	if err != nil || accepted.Status != http.StatusAccepted || accepted.ID != "" || requests.Load() != 1 {
		t.Fatal("a 2xx response without a JSON message ID lost its acceptance status")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := provider.Send(canceled, input); !errors.Is(err, context.Canceled) || requests.Load() != 1 {
		t.Fatal("a canceled raw send produced a second delivery")
	}
}

type analyticsRecorder struct {
	events chan analytics.Event
}

func (r analyticsRecorder) Track(_ context.Context, event analytics.Event) error {
	r.events <- event
	return nil
}

func (analyticsRecorder) Identify(context.Context, analytics.User) error { return nil }
func (analyticsRecorder) Page(context.Context, analytics.PageView) error { return nil }

func TestResendFailureTelemetryAndCredentialRedaction(t *testing.T) {
	var requests atomic.Int32
	const key = "go_fixture_resend_credential"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		switch requests.Add(1) {
		case 1:
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("Go private gateway diagnostic"))
		case 2:
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{"name": key})
		default:
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]string{"id": key})
		}
	}))
	defer server.Close()
	registry := new(bond.Registry)
	recorder := analyticsRecorder{events: make(chan analytics.Event, 4)}
	if err := analytics.SetProvider(registry, recorder); err != nil {
		t.Fatal(err)
	}
	assertEvent := func(operation, classification string) {
		t.Helper()
		select {
		case event := <-recorder.events:
			if event.Name != "bond.failure" || len(event.Properties) != 3 || event.Properties["bond"] != "emails-resend" ||
				event.Properties["operation"] != operation || event.Properties["errorName"] != classification {
				t.Fatal("failure telemetry omitted its class or included message data")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Resend failed to report its failure")
		}
	}
	t.Setenv(KeyName, "")
	missing, err := New(Config{Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	message := emails.Message{From: mail.Address{Address: "go-sender@example.invalid"}, To: []mail.Address{{Address: "go-to@example.invalid"}}, Text: "Go message"}
	if _, err := missing.SendMail(t.Context(), message); err == nil || requests.Load() != 0 {
		t.Fatal("an unconfigured transport attempted a delivery")
	}
	assertEvent("prepare", "EmailConfigurationOrMessageError")
	provider, err := New(Config{APIKey: key, BaseURL: server.URL, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	var failed *APIError
	if _, err := provider.SendMail(t.Context(), message); !errors.As(err, &failed) || failed.Status != http.StatusBadGateway || failed.Code != "" ||
		strings.Contains(err.Error(), "diagnostic") {
		t.Fatal("gateway error lost its HTTP classification or exposed the response")
	}
	assertEvent("send", "ResendHttp502")
	input := Request{From: "go-sender@example.invalid", To: []string{"go-to@example.invalid"}, Text: "Go message"}
	if _, err := provider.Send(t.Context(), input); !errors.As(err, &failed) || failed.Status != http.StatusForbidden || failed.Code != "" || strings.Contains(err.Error(), key) {
		t.Fatal("an upstream error code exposed the configured credential")
	}
	assertEvent("send", "ResendHttp403")
	if result, err := provider.Send(t.Context(), input); err != nil || result.Status != http.StatusAccepted || result.ID != "" || requests.Load() != 3 {
		t.Fatal("a successful reply exposed the credential or lost its acceptance status")
	}
}
