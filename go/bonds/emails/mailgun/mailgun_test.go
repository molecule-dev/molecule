package mailgun_test

import (
	"context"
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

	"github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/httpclient"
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

func sampleMessage() emails.Message {
	return emails.Message{
		From:    mail.Address{Address: "sender@sandbox-go.mailgun.org"},
		To:      []mail.Address{{Name: "Doe, Jane", Address: "jane@example.test"}},
		CC:      []mail.Address{{Address: "cc@example.test"}},
		BCC:     []mail.Address{{Address: "bcc@example.test"}},
		ReplyTo: &mail.Address{Name: "Support", Address: "reply@example.test"},
		Subject: "Hello Mailgun",
		Text:    "Plain body",
		HTML:    "<p>HTML body</p>",
	}
}

func TestMailgunSandboxFallbackAndFailureTelemetry(t *testing.T) {
	var mode atomic.Value
	mode.Store("sandbox-403")
	var requests atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		switch mode.Load().(string) {
		case "sandbox-403":
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				t.Errorf("invalid multipart form: %v", err)
			}
			wantTestMode := "yes"
			if strings.Contains(r.URL.Path, "mg.example.test") {
				wantTestMode = ""
			}
			if r.FormValue("o:testmode") != wantTestMode {
				t.Errorf("path %s: expected o:testmode=%q, got %q", r.URL.Path, wantTestMode, r.FormValue("o:testmode"))
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"message":"Sandbox subdomains are for test purposes only. Please add your own domain or add the address to authorized recipients."}`)
		case "other-403":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"message":"Domain is disabled"}`)
		case "rate-429":
			w.WriteHeader(http.StatusTooManyRequests)
		case "bad-json":
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"message":"missing id"}`)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer server.Close()

	events := make(chan analytics.Event, 4)
	registry := &bond.Registry{}
	if err := analytics.SetProvider(registry, captureAnalytics{events: events}); err != nil {
		t.Fatal(err)
	}

	// Sandbox domain auto-enables test mode and synthesizes success on sandbox 403 while tracking MailgunHttp403 once.
	sandboxProvider, err := mailgun.New(mailgun.Config{
		APIKey:   "go-mailgun-fixture",
		Domain:   "sandbox-go.mailgun.org",
		BaseURL:  server.URL,
		Registry: registry,
	})
	if err != nil {
		t.Fatal(err)
	}
	res, err := sandboxProvider.SendMail(t.Context(), sampleMessage())
	if err != nil {
		t.Fatalf("sandbox 403 should synthesize success in test mode, got %v", err)
	}
	wantAccepted := []string{"jane@example.test", "cc@example.test", "bcc@example.test"}
	if res.Response != "sandbox-test-mode" || !slices.Equal(res.Accepted, wantAccepted) || len(res.Rejected) != 0 ||
		!strings.HasPrefix(res.MessageID, "<sandbox-") || !strings.HasSuffix(res.MessageID, "@sandbox-go.mailgun.org>") {
		t.Fatalf("unexpected synthetic sandbox result: %+v", res)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-mailgun", "operation": "send", "errorName": "MailgunHttp403"})

	// A 403 that is NOT a sandbox refusal must still fail even when sandbox mode is active.
	analytics.ResetBondFailureThrottleForTests(registry)
	mode.Store("other-403")
	if _, err := sandboxProvider.SendMail(t.Context(), sampleMessage()); err == nil {
		t.Fatal("non-sandbox 403 should not synthesize success")
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-mailgun", "operation": "send", "errorName": "MailgunHttp403"})

	// A production domain never synthesizes success on 403 even if body mentions sandbox.
	analytics.ResetBondFailureThrottleForTests(registry)
	mode.Store("sandbox-403")
	prodProvider, err := mailgun.New(mailgun.Config{
		APIKey:   "go-mailgun-fixture",
		Domain:   "mg.example.test",
		BaseURL:  server.URL,
		Registry: registry,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prodProvider.SendMail(t.Context(), sampleMessage()); err == nil {
		t.Fatal("production domain synthesized success on 403")
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-mailgun", "operation": "send", "errorName": "MailgunHttp403"})

	// HTTP 429 records MailgunHttp429; malformed 200 JSON records MailgunError.
	mode.Store("rate-429")
	if _, err := prodProvider.SendMail(t.Context(), sampleMessage()); err == nil {
		t.Fatal("expected error on HTTP 429")
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-mailgun", "operation": "send", "errorName": "MailgunHttp429"})

	mode.Store("bad-json")
	if _, err := prodProvider.SendMail(t.Context(), sampleMessage()); err == nil {
		t.Fatal("expected error on missing Mailgun response ID")
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-mailgun", "operation": "send", "errorName": "MailgunError"})

	// Validation failure records prepare / EmailMessageError before hitting the network.
	before := requests.Load()
	invalid := sampleMessage()
	invalid.Subject = "line1\r\nline2"
	if _, err := prodProvider.SendMail(t.Context(), invalid); err == nil || requests.Load() != before {
		t.Fatalf("invalid subject was not rejected locally: err=%v", err)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "emails-mailgun", "operation": "prepare", "errorName": "EmailMessageError"})
}

type captureHTTP struct {
	lastURL string
}

func (c *captureHTTP) Do(_ context.Context, req httpclient.Request) (httpclient.Response, error) {
	c.lastURL = req.URL
	return httpclient.Response{Status: http.StatusOK, Body: []byte(`{"id":"<ok@eu.example.test>","message":"Queued. Thank you."}`)}, nil
}

func TestMailgunConfigHostNormalizationAndFormatting(t *testing.T) {
	// Regional bare hostname via MAILGUN_API_HOST normalizes to https://api.eu.mailgun.net.
	t.Setenv("MAILGUN_API_HOST", "api.eu.mailgun.net")
	t.Setenv("MAILGUN_TEST_MODE", "true")
	capClient := &captureHTTP{}
	euProvider, err := mailgun.New(mailgun.Config{APIKey: "go-eu-fixture", Domain: "mg.eu.example.test", HTTP: capClient})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := euProvider.SendMail(t.Context(), sampleMessage()); err != nil {
		t.Fatalf("regional EU send failed: %v", err)
	}
	if capClient.lastURL != "https://api.eu.mailgun.net/v3/mg.eu.example.test/messages" {
		t.Fatalf("unexpected regional Mailgun URL: %q", capClient.lastURL)
	}

	// Bare hostname in Config.BaseURL also normalizes cleanly; non-HTTP scheme is rejected.
	capBase := &captureHTTP{}
	if p, err := mailgun.New(mailgun.Config{APIKey: "go-eu-fixture", Domain: "mg.eu.example.test", BaseURL: "api.eu.mailgun.net", HTTP: capBase}); err != nil {
		t.Fatalf("bare Config.BaseURL rejected: %v", err)
	} else if _, err := p.SendMail(t.Context(), sampleMessage()); err != nil || capBase.lastURL != "https://api.eu.mailgun.net/v3/mg.eu.example.test/messages" {
		t.Fatalf("unexpected bare Config.BaseURL target: %q err=%v", capBase.lastURL, err)
	}
	if _, err := mailgun.New(mailgun.Config{APIKey: "go-key", Domain: "mg.example.test", BaseURL: "ftp://api.mailgun.net"}); err == nil {
		t.Fatal("non-HTTP Mailgun host was accepted")
	}

	// Verify multipart field formatting: quoted names, multiple recipients, regular + default-MIME attachment, MAILGUN_TEST_MODE.
	var gotTo []string
	var gotTestMode, gotFilename, gotContentType string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("invalid multipart: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		gotTo = append([]string(nil), r.MultipartForm.Value["to"]...)
		gotTestMode = r.FormValue("o:testmode")
		file, hdr, err := r.FormFile("attachment")
		if err != nil {
			t.Errorf("missing regular attachment: %v", err)
		} else {
			_ = file.Close()
			gotFilename = hdr.Filename
			gotContentType = hdr.Header.Get("Content-Type")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"<msg-1@mg.example.test>","message":"Queued. Thank you."}`)
	}))
	defer server.Close()

	provider, err := mailgun.New(mailgun.Config{APIKey: "go-key", Domain: "mg.example.test", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	msg := sampleMessage()
	msg.To = append(msg.To, mail.Address{Address: "second@example.test"})
	msg.Attachments = []emails.Attachment{{Filename: "raw.bin", Content: []byte{1, 2, 3}}}
	res, err := provider.SendMail(t.Context(), msg)
	if err != nil || res.MessageID != "<msg-1@mg.example.test>" || res.Response != "Queued. Thank you." {
		t.Fatalf("unexpected Mailgun send result: %+v %v", res, err)
	}
	if gotTestMode != "yes" || len(gotTo) != 2 || gotTo[0] != `"Doe, Jane" <jane@example.test>` || gotTo[1] != "second@example.test" ||
		gotFilename != "raw.bin" || gotContentType != "application/octet-stream" {
		t.Fatalf("unexpected Mailgun wire formatting: testmode=%q to=%v file=%q type=%q", gotTestMode, gotTo, gotFilename, gotContentType)
	}

	// Rejects invalid domain and multiline API key.
	if _, err := mailgun.New(mailgun.Config{APIKey: "go-key", Domain: "bad..domain", BaseURL: server.URL}); err == nil {
		t.Fatal("invalid domain was accepted")
	}
	if _, err := mailgun.New(mailgun.Config{APIKey: "bad\nkey", Domain: "mg.example.test", BaseURL: server.URL}); err == nil {
		t.Fatal("multiline API key was accepted")
	}

	// SecretDefinitions contract.
	defs := mailgun.SecretDefinitions()
	if len(defs) != 2 || defs[0].Key != "MAILGUN_API_KEY" || defs[1].Key != "MAILGUN_DOMAIN" || defs[1].Example != "mg.example.com" {
		t.Fatalf("unexpected Mailgun secret definitions: %+v", defs)
	}
}
