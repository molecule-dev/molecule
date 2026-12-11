package smtp_test

import (
	"context"
	"crypto/rand"
	"net/mail"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/utilities/smtp"
)

func TestMailpitLive(t *testing.T) {
	address := os.Getenv("MOLECULE_TEST_MAILPIT_URL")
	if address == "" {
		t.Skip("set MOLECULE_TEST_MAILPIT_URL for the local Mailpit fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	client, err := smtp.New(smtp.Config{Host: "127.0.0.1", Port: 1025, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err = client.Verify(ctx); err != nil {
		t.Fatalf("Mailpit SMTP verification failed: %v", err)
	}
	suffix := strings.ToLower(rand.Text())
	subject := "go-mailpit-" + suffix
	text := "go test email body"
	html := "<p>go test email body</p>"
	attachmentPath := filepath.Join(t.TempDir(), "go-note.txt")
	if err := os.WriteFile(attachmentPath, []byte("go test attachment"), 0600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(attachmentPath)
	if err != nil {
		t.Fatal(err)
	}
	attachment, err := emails.ReadAttachment("go-note.txt", "text/plain", "", file, 1024)
	_ = file.Close()
	if err != nil {
		t.Fatal(err)
	}
	message := emails.Message{
		From:    mail.Address{Name: "Go SMTP Fixture", Address: "go-sender@example.test"},
		To:      []mail.Address{{Address: "go-recipient@example.test"}},
		BCC:     []mail.Address{{Address: "go-hidden@example.test"}},
		Subject: subject, Text: text, HTML: html,
		Attachments: []emails.Attachment{attachment},
	}
	result, err := client.SendMail(ctx, message)
	if err != nil || len(result.Accepted) != 2 || len(result.Rejected) != 0 || result.MessageID == "" {
		t.Fatalf("SMTP did not accept the Mailpit fixture: %v", err)
	}
	http, err := nethttp.New(nethttp.Config{BaseURL: address})
	if err != nil {
		t.Fatal("could not initialize Mailpit client")
	}
	var fixtureID string
	defer func() {
		if fixtureID == "" {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, err := http.Do(cleanup, httpclient.Request{
			Method: "DELETE", URL: "/api/v1/messages", Body: map[string][]string{"IDs": {fixtureID}},
		})
		if err != nil {
			t.Error("could not remove isolated Mailpit message")
		}
	}()
	for turn := 0; turn < 20; turn++ {
		listed, _, err := httpclient.JSON[struct {
			Messages []struct{ ID, Subject string }
		}](ctx, http, httpclient.Request{URL: "/api/v1/messages"})
		if err != nil {
			t.Fatal("could not list Mailpit fixtures")
		}
		for _, record := range listed.Messages {
			if record.Subject == subject {
				fixtureID = record.ID
				break
			}
		}
		if fixtureID != "" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if fixtureID == "" {
		t.Fatal("SMTP-accepted message did not reach Mailpit")
	}
	observed, _, err := httpclient.JSON[struct {
		Subject, Text, HTML string
		Attachments         []struct{ FileName string }
	}](ctx, http, httpclient.Request{URL: "/api/v1/message/" + fixtureID})
	if err != nil || observed.Subject != subject || strings.TrimSpace(observed.Text) != text || strings.TrimSpace(observed.HTML) != html ||
		len(observed.Attachments) != 1 || observed.Attachments[0].FileName != "go-note.txt" {
		t.Fatalf("Mailpit did not receive expected MIME parts: %v", err)
	}
}

func TestSMTPRejectsInvalidMessage(t *testing.T) {
	client, err := smtp.New(smtp.Config{Host: "127.0.0.1", Port: 1})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.SendMail(t.Context(), emails.Message{
		From: mail.Address{Address: "go-sender@example.test"}, To: []mail.Address{{Address: "go-recipient@example.test"}},
		Subject: "valid\r\nBcc: other@example.test", Text: "go-content",
	})
	if err == nil || !strings.Contains(err.Error(), "invalid subject") {
		t.Fatal("invalid header was accepted before connecting")
	}
}
