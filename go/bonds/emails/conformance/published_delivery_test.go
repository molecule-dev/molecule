package conformance_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
	"github.com/molecule-dev/molecule/go/bonds/emails/sendgrid"
	"github.com/molecule-dev/molecule/go/core/emails"
)

type deliveryProjection struct {
	From, FromName, To, CC, BCC, ReplyTo string
	Subject, Text, HTML                  string
	Attachment, ContentID                string
	Sandbox                              bool
}

func TestPublishedEmailDeliveryWire(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_EMAIL_DELIVERY_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned Mailgun and SendGrid providers")
	}
	if !filepath.IsAbs(modules) {
		t.Fatal("the published email comparison needs an absolute fixture directory")
	}
	for _, vendor := range []string{"mailgun", "sendgrid"} {
		t.Run(vendor, func(t *testing.T) {
			exercisePublishedDelivery(t, modules, vendor)
		})
	}
}

func exercisePublishedDelivery(t *testing.T, modules, vendor string) {
	t.Helper()
	const key = "SG.go-transport-fixture"
	const domain = "go-test.example.com"
	values := make(chan deliveryProjection, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Error("the delivery provider used an unexpected method")
			w.WriteHeader(400)
			return
		}
		if vendor == "mailgun" {
			user, password, ok := r.BasicAuth()
			if r.URL.Path != "/v3/"+domain+"/messages" || !ok || user != "api" || password != key {
				t.Error("the Mailgun delivery request did not use the local fixture endpoint and account")
			}
			values <- mailgunProjection(t, r)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"go-mailgun-message","message":"Queued. Thank you."}`)
			return
		}
		if r.URL.Path != "/v3/mail/send" || r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("the SendGrid delivery request did not use the local fixture endpoint and account")
		}
		values <- sendgridProjection(t, r)
		w.Header().Set("X-Message-Id", "go-sendgrid-message")
		w.WriteHeader(202)
	}))
	defer server.Close()
	message := exampleMessage()
	message.Headers = nil
	if vendor == "sendgrid" {
		message.Attachments[0].ContentID = ""
	}
	var provider emails.Transport
	var err error
	if vendor == "mailgun" {
		provider, err = mailgun.New(mailgun.Config{APIKey: key, Domain: domain, BaseURL: server.URL, Sandbox: true})
	} else {
		provider, err = sendgrid.New(sendgrid.Config{APIKey: key, BaseURL: server.URL, Sandbox: true})
	}
	if err != nil {
		t.Fatal("could not configure the native delivery provider")
	}
	native, err := provider.SendMail(t.Context(), message)
	if err != nil {
		t.Fatal("the native delivery provider did not accept the local test message")
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedDelivery, vendor)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "MAILGUN_API_KEY=" + key, "MAILGUN_API_HOST=" + server.URL,
		"MAILGUN_DOMAIN=" + domain, "MAILGUN_TEST_MODE=true", "SENDGRID_API_KEY=" + key, "SENDGRID_BASE_URL=" + server.URL, "SENDGRID_TEST_MODE=true"}
	output, err := command.Output()
	var published emails.Result
	if err != nil || json.Unmarshal(output, &published) != nil || len(values) != 2 {
		t.Fatalf("the published delivery fixture did not finish: %v", err)
	}
	actual, reference := <-values, <-values
	if !reflect.DeepEqual(native, published) {
		t.Errorf("local %s send response differs: Go %+v; published %+v", vendor, native, published)
	}
	if actual != reference || !actual.Sandbox || actual.Attachment != "go-data" || actual.ContentID != message.Attachments[0].ContentID {
		t.Errorf("local %s send projection differs: Go %+v; published %+v", vendor, actual, reference)
	}
}

func mailgunProjection(t *testing.T, r *http.Request) deliveryProjection {
	t.Helper()
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		t.Error("Mailgun did not send a valid multipart message")
		return deliveryProjection{}
	}
	from, err := mail.ParseAddress(r.FormValue("from"))
	if err != nil {
		t.Error("Mailgun omitted the sender mailbox")
		return deliveryProjection{}
	}
	file, header, err := r.FormFile("inline")
	if err != nil {
		t.Error("Mailgun omitted the inline attachment")
		return deliveryProjection{}
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		t.Error("could not read the Mailgun fixture attachment")
	}
	return deliveryProjection{From: from.Address, FromName: from.Name, To: r.FormValue("to"), CC: r.FormValue("cc"), BCC: r.FormValue("bcc"),
		ReplyTo: r.FormValue("h:Reply-To"), Subject: r.FormValue("subject"), Text: r.FormValue("text"), HTML: r.FormValue("html"),
		Attachment: string(data), ContentID: header.Filename, Sandbox: r.FormValue("o:testmode") == "yes"}
}

func sendgridProjection(t *testing.T, r *http.Request) deliveryProjection {
	t.Helper()
	type mailbox struct{ Email, Name string }
	var value struct {
		From             mailbox
		Subject          string
		Personalizations []struct{ To, CC, BCC []mailbox }
		Content          []struct{ Type, Value string }
		Attachments      []struct {
			Content   []byte
			ContentID string `json:"content_id"`
		}
		ReplyTo      mailbox `json:"reply_to"`
		MailSettings struct {
			SandboxMode struct{ Enable bool } `json:"sandbox_mode"`
		} `json:"mail_settings"`
	}
	if json.NewDecoder(r.Body).Decode(&value) != nil || len(value.Personalizations) != 1 ||
		len(value.Content) != 2 || len(value.Attachments) != 1 {
		t.Error("SendGrid did not send a valid delivery projection")
		return deliveryProjection{}
	}
	recipients := func(values []mailbox) string {
		addresses := make([]string, len(values))
		for i, address := range values {
			addresses[i] = address.Email
		}
		return strings.Join(addresses, ",")
	}
	p := value.Personalizations[0]
	return deliveryProjection{From: value.From.Email, FromName: value.From.Name, To: recipients(p.To), CC: recipients(p.CC), BCC: recipients(p.BCC),
		ReplyTo: value.ReplyTo.Email, Subject: value.Subject, Text: value.Content[0].Value, HTML: value.Content[1].Value,
		Attachment: string(value.Attachments[0].Content), ContentID: value.Attachments[0].ContentID, Sandbox: value.MailSettings.SandboxMode.Enable}
}

const publishedDelivery = `
const modules = {
  mailgun: () => import('@molecule/api-emails-mailgun'),
  sendgrid: () => import('@molecule/api-emails-sendgrid'),
}
const vendor = process.argv[1]
const { provider } = await modules[vendor]()
const result = await provider.sendMail({
  from: { name: 'Go sender', address: 'go-sender@example.com' },
  to: 'go-to@example.com', cc: 'go-cc@example.com', bcc: 'go-bcc@example.com', replyTo: 'go-reply@example.com',
  subject: 'go-email-verification', text: 'go-text', html: '<p>go-html</p>',
  attachments: [{ filename: 'go-attachment.txt', ...(vendor === 'mailgun' ? { cid: 'go-inline' } : {}),
    content: Buffer.from('go-data'), contentType: 'text/plain' }],
})
process.stdout.write(JSON.stringify(result))
`
