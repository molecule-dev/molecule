package ses

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestSESContractRedirectMIMEAndDefaults(t *testing.T) {
	// SecretDefinitions match @molecule/api-emails-ses.
	defs := SecretDefinitions()
	if len(defs) != 3 || defs[0].Key != "AWS_ACCESS_KEY_ID" || defs[1].Key != "AWS_SECRET_ACCESS_KEY" || defs[2].Key != "AWS_SES_REGION" {
		t.Fatalf("unexpected SES secret definitions: %+v", defs)
	}
	for _, d := range defs {
		if d.Required == nil || !*d.Required {
			t.Fatalf("SES secret %s must be required", d.Key)
		}
	}

	// Invalid region and invalid endpoint are rejected cleanly.
	if _, err := Open(t.Context(), Config{Region: "bad region"}); err == nil {
		t.Fatal("invalid SES region was accepted")
	}
	if _, err := Open(t.Context(), Config{Endpoint: "http://not-loopback.example.test", Credentials: credentials.NewStaticCredentialsProvider("id", "sec", "")}); err == nil {
		t.Fatal("non-loopback HTTP SES endpoint was accepted")
	}

	// Redirects are refused and never forward SigV4 headers or raw MIME to another origin.
	var redirectCalls atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	var mode atomic.Value
	mode.Store("ok")
	var lastRaw []byte
	var lastAuth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuth = r.Header.Get("Authorization")
		switch mode.Load().(string) {
		case "redirect":
			http.Redirect(w, r, redirectTarget.URL+"/steal", http.StatusTemporaryRedirect)
			return
		case "qualified-id":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"MessageId":"already@custom.amazonses.com"}`)
			return
		}
		var body struct {
			Content struct{ Raw struct{ Data []byte } }
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("invalid SES request body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		lastRaw = body.Content.Raw.Data
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"MessageId":"go-ses-default-region"}`)
	}))
	defer server.Close()

	// Default region us-east-1 when AWS_SES_REGION is unset.
	t.Setenv("AWS_SES_REGION", "")
	t.Setenv("AWS_SES_ENDPOINT", server.URL)
	provider, err := Open(t.Context(), Config{
		Credentials: credentials.NewStaticCredentialsProvider("go-id", "go-secret", ""),
	})
	if err != nil {
		t.Fatal(err)
	}

	from := mail.Address{Name: "Go Sender", Address: "from@example.test"}
	to := mail.Address{Address: "to@example.test"}
	bcc := mail.Address{Address: "bcc@example.test"}
	replyTo := mail.Address{Address: "reply@example.test"}

	// Inline image (multipart/related) + regular attachment.
	res, err := provider.SendMail(t.Context(), emails.Message{
		From:    from,
		To:      []mail.Address{to},
		BCC:     []mail.Address{bcc},
		ReplyTo: &replyTo,
		Subject: "Inline & regular",
		Text:    "Plain",
		HTML:    `<p><img src="cid:logo" /></p>`,
		Attachments: []emails.Attachment{
			{Filename: "logo.png", Content: []byte("png-bytes"), MIMEType: "image/png", ContentID: "logo"},
			{Filename: "doc.txt", Content: []byte("doc-bytes"), MIMEType: "text/plain"},
		},
	})
	if err != nil || res.MessageID != "<go-ses-default-region@us-east-1.amazonses.com>" || !strings.Contains(lastAuth, "/us-east-1/ses/aws4_request") {
		t.Fatalf("default region SES send failed: res=%+v auth=%q err=%v", res, lastAuth, err)
	}
	parsed := parseNormalizedMail(t, lastRaw)
	if len(parsed.Parts) != 4 || parsed.Parts[2].ID != "<logo>" || parsed.Parts[2].Disposition != "inline" ||
		!strings.Contains(parsed.Parts[2].Parent, "multipart/related") || parsed.Parts[3].Filename != "doc.txt" {
		t.Fatalf("unexpected inline+regular MIME structure: %+v", parsed.Parts)
	}

	// Single attachment-only message without text/HTML.
	if _, err := provider.SendMail(t.Context(), emails.Message{
		From:        from,
		To:          []mail.Address{to},
		ReplyTo:     &replyTo,
		Subject:     "Attachment only",
		Attachments: []emails.Attachment{{Filename: "only.txt", Content: []byte("solo"), MIMEType: "text/plain"}},
	}); err != nil {
		t.Fatalf("single attachment-only send failed: %v", err)
	}
	singleParsed := parseNormalizedMail(t, lastRaw)
	if len(singleParsed.Parts) != 1 || singleParsed.Parts[0].Filename != "only.txt" || singleParsed.Parts[0].Content != "solo" {
		t.Fatalf("unexpected single attachment-only MIME: %+v", singleParsed.Parts)
	}

	// Multiple attachments-only message without text/HTML.
	if _, err := provider.SendMail(t.Context(), emails.Message{
		From:    from,
		To:      []mail.Address{to},
		ReplyTo: &replyTo,
		Subject: "Two attachments",
		Attachments: []emails.Attachment{
			{Filename: "a.txt", Content: []byte("aaa"), MIMEType: "text/plain"},
			{Filename: "b.txt", Content: []byte("bbb"), MIMEType: "text/plain"},
		},
	}); err != nil {
		t.Fatalf("multi attachment-only send failed: %v", err)
	}
	multiParsed := parseNormalizedMail(t, lastRaw)
	if len(multiParsed.Parts) != 2 || multiParsed.Parts[0].Filename != "a.txt" || multiParsed.Parts[1].Filename != "b.txt" {
		t.Fatalf("unexpected multi attachment-only MIME: %+v", multiParsed.Parts)
	}

	// MessageId already containing '@' is preserved without appending region suffix.
	mode.Store("qualified-id")
	qualRes, err := provider.SendMail(t.Context(), emails.Message{From: from, To: []mail.Address{to}, Subject: "Q", Text: "ok"})
	if err != nil || qualRes.MessageID != "<already@custom.amazonses.com>" || qualRes.Response != "already@custom.amazonses.com" {
		t.Fatalf("qualified MessageId was altered: %+v %v", qualRes, err)
	}

	// 307 redirect is blocked without reaching redirectTarget.
	mode.Store("redirect")
	if _, err := provider.SendMail(t.Context(), emails.Message{From: from, To: []mail.Address{to}, Subject: "R", Text: "ok"}); err == nil || redirectCalls.Load() != 0 {
		t.Fatalf("SES followed redirect: err=%v calls=%d", err, redirectCalls.Load())
	}

	// Missing credentials emits SesError analytics event and returns 503 ConfigError.
	registry := &bond.Registry{}
	events := make(chan analytics.Event, 1)
	if err := analytics.SetProvider(registry, sesDiagnostics{events: events}); err != nil {
		t.Fatal(err)
	}
	uncred, err := Open(t.Context(), Config{
		Endpoint: server.URL,
		Registry: registry,
		Credentials: aws.CredentialsProviderFunc(func(_ context.Context) (aws.Credentials, error) {
			return aws.Credentials{}, errors.New("no creds")
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	var setup *secrets.ConfigError
	if _, err := uncred.SendMail(t.Context(), emails.Message{From: from, To: []mail.Address{to}, Subject: "C", Text: "ok"}); !errors.As(err, &setup) ||
		setup.StatusCode() != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 ConfigError for missing credentials, got %v", err)
	}
	select {
	case event := <-events:
		want := analytics.Properties{"bond": "emails-ses", "operation": "send", "errorName": "SesError"}
		if event.Name != "bond.failure" || !reflect.DeepEqual(event.Properties, want) {
			t.Fatalf("unexpected analytics event for missing credentials: %+v", event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing credentials did not emit SesError failure event")
	}
}
