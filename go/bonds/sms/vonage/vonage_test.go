package vonage

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/sms"
)

func TestVonageSMSProtocol(t *testing.T) {
	const recipient = "+15005550006"
	const callback = "https://example.com/go-sms-callback"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/sms/json" || r.ParseForm() != nil ||
			r.Form.Get("api_key") != "go-fixture-account" || r.Form.Get("api_secret") != "go-fixture-auth" ||
			r.Form.Get("from") != "GoFixture" || r.Form.Get("to") != recipient {
			t.Error("Vonage did not send its documented SMS form")
		}
		switch r.Form.Get("text") {
		case "go-callback":
			if r.Form.Get("callback") != callback || r.Form.Get("status-report-req") != "true" {
				t.Error("Vonage did not enable delivery callbacks")
			}
			_, _ = io.WriteString(w, `{"messages":[{"message-id":"go-vonage","status":"0"}]}`)
		case "go-rejected":
			_, _ = io.WriteString(w, `{"messages":[{"status":"29","error-text":"go-fixture-sensitive-message"}]}`)
		default:
			_, _ = io.WriteString(w, `{"messages":[{"messageId":"go-normalized","status":"0","to":"+15005550006"}]}`)
		}
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL, APIKey: "go-fixture-account", APISecret: "go-fixture-auth", DefaultFrom: "GoFixture"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := p.Send(t.Context(), recipient, "go-callback", sms.Options{CallbackURL: callback})
	if err != nil || result.Status != sms.Queued || result.ID != "go-vonage" || result.To != recipient {
		t.Fatal("Vonage raw message identifier did not become the expected receipt")
	}
	if _, err := p.Send(t.Context(), recipient, "go-scheduled", sms.Options{ScheduledAt: time.Now()}); !errors.Is(err, sms.ErrScheduling) {
		t.Fatal("Vonage accepted unsupported scheduled sending")
	}
	var rejected *Rejected
	if _, err := p.Send(t.Context(), recipient, "go-rejected", sms.Options{}); !errors.As(err, &rejected) || rejected.Code != 29 ||
		strings.Contains(err.Error(), "go-fixture-sensitive-message") {
		t.Fatal("Vonage rejection did not return its safe error code")
	}
	batch := p.SendBulk(t.Context(), []sms.Message{{To: recipient, Message: "go-rejected"}, {To: recipient, Message: "go-ok"}})
	if batch.Failed != 1 || batch.Successful != 1 || batch.Results[1].ID != "go-normalized" {
		t.Fatal("Vonage bulk did not continue after an individual rejection")
	}
	if _, err := p.GetStatus(t.Context(), "go-vonage"); !errors.Is(err, sms.ErrStatusPolling) || hits.Load() != 4 {
		t.Fatal("Vonage status or invalid requests reached the transport")
	}
}

func TestVonageCredentialScopeAndAcceptance(t *testing.T) {
	const key, secret = "go-local-key", "go-local-secret"
	const to = "+15005550006"
	var followed, posted atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		followed.Add(1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer target.Close()
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ParseForm() != nil || r.Form.Get("api_key") != key || r.Form.Get("api_secret") != secret || r.Form.Get("from") != "GoOverride" {
			t.Error("the owned endpoint lost its explicit credentials or sender override")
		}
		posted.Add(1)
		switch r.Form.Get("text") {
		case "go-redirect":
			http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
		case "go-accepted":
			_, _ = io.WriteString(w, `{"messages":[{"message-id":"go-raw-id","messageId":"go-sdk-id","status":"0"},{"message-id":"go-next-part","status":"0"}]}`)
		case "go-missing-id":
			_, _ = io.WriteString(w, `{"messages":[{"status":"0"}]}`)
		case "go-echoed":
			_, _ = fmt.Fprintf(w, `{"messages":[{"messageId":%q,"status":"0","to":%q}]}`, secret, secret)
		default:
			_, _ = io.WriteString(w, `{"messages":[{"status":"unknown"}]}`)
		}
	}))
	defer endpoint.Close()
	t.Setenv(keyName, "go-ambient-key")
	t.Setenv(secretName, "go-ambient-secret")
	t.Setenv(senderName, "")
	options := sms.Options{From: "GoOverride"}
	unauthorized, err := New(Config{BaseURL: endpoint.URL})
	if err != nil {
		t.Fatal(err)
	}
	var missing *secrets.ConfigError
	if _, err := unauthorized.Send(t.Context(), to, "go-scope", options); !errors.As(err, &missing) || missing.ErrorKey() != "config.notConfigured" ||
		!strings.Contains(missing.Error(), keyName) || posted.Load() != 0 {
		t.Fatal("a custom endpoint inherited ambient credentials or lost setup guidance")
	}
	cfg := Config{BaseURL: endpoint.URL, APIKey: key, APISecret: secret}
	provider, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(data), secret) || strings.Contains(fmt.Sprintf("%#v %#v", cfg, provider), secret) {
		t.Fatal("diagnostics exposed the Vonage credential")
	}
	if _, err := provider.Send(t.Context(), to, "go-no-sender", sms.Options{}); !errors.Is(err, sms.ErrSenderRequired) ||
		!errors.As(err, &missing) || !strings.Contains(missing.Error(), senderName) || posted.Load() != 0 {
		t.Fatal("missing sender did not return its setup diagnostic before delivery")
	}
	for _, entry := range []struct{ input, id string }{
		{"go-accepted", "go-sdk-id"}, {"go-missing-id", ""}, {"go-echoed", ""},
	} {
		result, err := provider.Send(t.Context(), to, entry.input, options)
		if err != nil || result.Status != sms.Queued || result.ID != entry.id || result.To != to {
			t.Fatal("accepted message lost its provider-neutral result or exposed credentials")
		}
	}
	if _, err := provider.Send(t.Context(), to, "go-malformed", options); err == nil || strings.Contains(err.Error(), secret) {
		t.Fatal("an invalid provider status was accepted or exposed credentials")
	}
	if _, err := provider.Send(t.Context(), to, "go-redirect", options); err == nil || followed.Load() != 0 || posted.Load() != 5 {
		t.Fatal("the transport followed a credentialed redirect or retried delivery")
	}
}
