package app

import (
	"net/mail"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/emailsinbound/mailgun"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/emailtemplates"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestAppEmailTemplateBinding(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-email-templates.sqlite"))
	if err != nil {
		t.Fatal("could not open the email template test application database")
	}
	transport := new(capture.Provider)
	const key = "subscription.started"
	from := mail.Address{Address: "go-app-template-sender@example.test"}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{}, Emails: transport, EmailFrom: from,
		RequiredSingletons: []string{emailtemplates.Category},
		EmailTemplates: []emailtemplates.Template{{Key: key, SubjectKey: "go.app.subject", DefaultSubject: "go-welcome {{name}}",
			TextKey: "go.app.text", DefaultText: "Hi {{name}}"}},
	})
	service, err := bond.RequireSingleton[*emailtemplates.Service](fixture.runtime.Registry(), emailtemplates.Category)
	if err != nil {
		t.Fatal("email template service was not bonded during application startup")
	}
	if _, err := service.Send(t.Context(), key, emailtemplates.SendOptions{From: from,
		To: []mail.Address{{Address: "go-app-template-recipient@example.test"}}, Variables: emailtemplates.Variables{"name": "Go"}}); err != nil {
		t.Fatal("runtime could not send its configured email template override")
	}
	if records := transport.Messages(); len(records) != 1 || records[0].Subject != "go-welcome Go" || records[0].Text != "Hi Go" || records[0].HTML != "" {
		t.Fatal("runtime delivery did not use the registered plain-text override")
	}
}

func TestAppInboundMailBinding(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-inbound-emails.sqlite"))
	if err != nil {
		t.Fatal("could not open the inbound email test application database")
	}
	provider := mailgun.New(mailgun.Config{SigningKey: "go-inbound-test-key"})
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{}, InboundEmail: provider,
		RequiredSingletons: []string{emailsinbound.Category}})
	active, err := emailsinbound.GetProvider(fixture.runtime.Registry())
	if err != nil || active != provider || !emailsinbound.HasProvider(fixture.runtime.Registry()) || emailsinbound.SupportsReply(fixture.runtime.Registry()) {
		t.Fatal("application did not preserve the configured receive-only provider")
	}
}
