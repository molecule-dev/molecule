package resend

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/emails"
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
