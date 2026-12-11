package emailwire_test

import (
	"net/mail"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/internal/emailwire"
)

func TestEmailWireValidationAndHeaders(t *testing.T) {
	valid := emails.Message{
		From:    mail.Address{Name: "Sender", Address: "from@example.test"},
		To:      []mail.Address{{Address: "to@example.test"}},
		Subject: "Hello",
		Text:    "Body",
		Headers: map[string]string{"X-Custom": "ok"},
	}
	if err := emailwire.Validate(valid); err != nil {
		t.Fatalf("valid message rejected: %v", err)
	}

	// Attachment-only rejected by Validate, accepted by ValidateMIME.
	attOnly := emails.Message{
		From:        valid.From,
		To:          valid.To,
		Subject:     "File",
		Attachments: []emails.Attachment{{Filename: "doc.txt", Content: []byte("hi"), MIMEType: "text/plain"}},
	}
	if err := emailwire.Validate(attOnly); err == nil {
		t.Fatal("Validate accepted attachment-only message without text/HTML")
	}
	if err := emailwire.ValidateMIME(attOnly); err != nil {
		t.Fatalf("ValidateMIME rejected attachment-only message: %v", err)
	}

	// Conflicting, duplicate-case, control-char, and oversized headers are rejected.
	for _, hdrs := range []map[string]string{
		{"From": "spoof@example.test"},
		{"Content-Type": "text/html"},
		{"Resent-From": "spoof@example.test"},
		{"X-Test": "1", "x-test": "2"},
		{"X-Bad": "line1\r\nline2"},
		{"X-Long": strings.Repeat("a", 1000)},
	} {
		if err := emailwire.ValidateHeaders(hdrs); err == nil {
			t.Fatalf("invalid headers accepted: %+v", hdrs)
		}
	}

	// Invalid attachment metadata / MIME type / address rejected.
	badMime := attOnly
	badMime.Attachments = []emails.Attachment{{Filename: "doc.txt", MIMEType: "not/valid/mime"}}
	if err := emailwire.ValidateMIME(badMime); err == nil {
		t.Fatal("invalid attachment MIME type accepted")
	}
	if emailwire.ValidAddress(mail.Address{Address: "Display <user@example.test>"}) {
		t.Fatal("ValidAddress accepted display name embedded in Address field")
	}
}

func TestEmailWireMIMEMessageStructure(t *testing.T) {
	msg := emails.Message{
		From:    mail.Address{Name: "Sender", Address: "from@example.test"},
		To:      []mail.Address{{Address: "to@example.test"}},
		CC:      []mail.Address{{Address: "cc@example.test"}},
		BCC:     []mail.Address{{Address: "secret-bcc@example.test"}},
		ReplyTo: &mail.Address{Address: "reply@example.test"},
		Subject: "Café",
		Text:    "Plain text",
		HTML:    `<p>HTML <img src="cid:img1"/></p>`,
		Headers: map[string]string{"X-Single": "one"},
		Attachments: []emails.Attachment{
			{Filename: "img.png", Content: []byte("png"), MIMEType: "image/png", ContentID: "img1"},
			{Filename: "file.txt", Content: []byte("data"), MIMEType: "text/plain"},
		},
	}
	buf, err := emailwire.MIMEMessageWithHeaders(msg, "<id@example.test>", map[string][]string{"X-Multi": {"a", "b"}})
	if err != nil {
		t.Fatalf("MIMEMessageWithHeaders failed: %v", err)
	}
	raw := buf.String()
	if strings.Contains(raw, "secret-bcc@example.test") || strings.Contains(raw, "\r\nBcc:") {
		t.Fatal("BCC recipient leaked into raw MIME message")
	}
	for _, want := range []string{"X-Single: one", "X-Multi: a", "X-Multi: b", "multipart/mixed", "multipart/alternative", "multipart/related", "Content-Id: <img1>"} {
		if !strings.Contains(raw, want) {
			t.Fatalf("raw MIME missing %q:\n%s", want, raw)
		}
	}

	// Conflicting repeated header with single Headers map is rejected.
	if _, err := emailwire.MIMEMessageWithHeaders(msg, "<id@example.test>", map[string][]string{"x-single": {"dup"}}); err == nil {
		t.Fatal("conflicting repeated header was accepted")
	}
}
