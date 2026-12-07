package capture_test

import (
	"net/mail"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/emails"
)

func TestCapture(t *testing.T) {
	var provider capture.Provider
	message := emails.Message{To: []mail.Address{{Address: "go-recipient@example.test"}},
		Subject: "go captured", Attachments: []emails.Attachment{{Filename: "go-test.txt", Content: []byte("original")}}}
	result, err := provider.SendMail(t.Context(), message)
	if err != nil || len(result.Accepted) != 1 || result.MessageID == "" {
		t.Fatal("capture did not report acceptance")
	}
	message.Attachments[0].Content[0] = 'X'
	first := provider.Messages()
	if len(first) != 1 || string(first[0].Attachments[0].Content) != "original" {
		t.Fatal("capture retained mutable input")
	}
	first[0].Attachments[0].Content[0] = 'Y'
	if string(provider.Messages()[0].Attachments[0].Content) != "original" {
		t.Fatal("capture exposed mutable stored data")
	}
	provider.Clear()
	if len(provider.Messages()) != 0 {
		t.Fatal("capture clear failed")
	}
}
