package emails_test

import (
	"context"
	"errors"
	"net/mail"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/i18n/simple"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type transportFunc func(context.Context, emails.Message) (emails.Result, error)

func (fn transportFunc) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	return fn(ctx, message)
}

func TestEmailTransportContract(t *testing.T) {
	registry := new(bond.Registry)
	if err := registry.ExpectSingleton(emails.Category); err != nil || registry.Validate() == nil || emails.HasTransport(registry) {
		t.Fatal("expected email transport did not fail closed")
	}
	translator := simple.New("en")
	translator.Add("en", map[string]string{"emails.error.noProvider": "Configure the mail transport."})
	if err := bond.Register[i18n.Provider](registry, i18n.Category, translator); err != nil {
		t.Fatal(err)
	}
	if _, err := emails.GetTransport(registry); !errors.Is(err, emails.ErrUnbonded) || err.Error() != "Configure the mail transport." || errors.Unwrap(err) == nil {
		t.Fatal("missing transport did not return the localized error with its cause")
	}
	attachment, err := emails.ReadAttachment("go-note.txt", "text/plain", "go-note", strings.NewReader("note"), 4)
	if err != nil || string(attachment.Content) != "note" || attachment.ContentID != "go-note" || attachment.MIMEType != "text/plain" {
		t.Fatal("bounded attachment did not retain all of its wire fields")
	}
	if _, err := emails.ReadAttachment("go-note.txt", "", "", strings.NewReader("note"), 3); !errors.Is(err, emails.ErrAttachmentSize) {
		t.Fatal("oversized attachment was accepted")
	}
	if _, err := emails.ReadAttachment("go-note.txt", "", "", nil, 3); !errors.Is(err, emails.ErrAttachmentInput) {
		t.Fatal("attachment with no source was accepted")
	}
	transport := transportFunc(func(ctx context.Context, message emails.Message) (emails.Result, error) {
		if ctx != t.Context() || message.Subject != "go-email" || len(message.Attachments) != 1 || message.Attachments[0].Filename != "go-note.txt" ||
			len(message.To) != 1 || message.To[0].Address != "go-core-mail@example.test" {
			t.Error("delegation changed the context or the email message")
		}
		return emails.Result{Accepted: []string{"go-core-mail@example.test"}, Rejected: []string{}, MessageID: "go-email-id"}, nil
	})
	if err := bond.RegisterNamed(registry, emails.Category, "go-capture", transport); err != nil || emails.HasTransport(registry) {
		t.Fatal("a named email transport was picked as the implicit default")
	}
	if emails.SetTransport(registry, transport) != nil || !emails.HasTransport(registry) || registry.Validate() != nil {
		t.Fatal("explicit transport did not satisfy its startup bond")
	}
	message := emails.Message{Subject: "go-email", To: []mail.Address{{Address: "go-core-mail@example.test"}}, Attachments: []emails.Attachment{attachment}}
	if result, err := emails.SendMail(t.Context(), registry, message); err != nil || result.MessageID != "go-email-id" || len(result.Accepted) != 1 || len(result.Rejected) != 0 {
		t.Fatal("send helper did not return the transport receipt")
	}
	failure := errors.New("go-transport-failure")
	if err := emails.SetTransport(registry, transportFunc(func(context.Context, emails.Message) (emails.Result, error) {
		return emails.Result{}, failure
	})); err != nil {
		t.Fatal("could not replace the application transport")
	}
	if _, err := emails.SendMail(t.Context(), registry, message); !errors.Is(err, failure) {
		t.Fatal("transport failure did not propagate to the caller")
	}
}
