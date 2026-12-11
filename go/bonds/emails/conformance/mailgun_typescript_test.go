package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestMailgunConfiguredTimeout(t *testing.T) {
	var requests atomic.Int32
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			<-r.Context().Done()
			close(release)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	t.Setenv("MAILGUN_TIMEOUT_MS", "100")
	config := mailgun.Config{APIKey: "go-fixture-key", Domain: "go-mail.example.test", BaseURL: server.URL}
	provider, err := mailgun.New(config)
	if err != nil {
		t.Fatal("could not configure the Mailgun timeout fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var failure *vendorwire.Failure
	if err := provider.Probe(ctx); !errors.As(err, &failure) || failure.Status != 0 || ctx.Err() != nil {
		t.Fatal("Mailgun did not apply its configured request deadline")
	}
	select {
	case <-release:
	case <-ctx.Done():
		t.Fatal("the configured deadline did not cancel the Mailgun request")
	}
	t.Setenv("MAILGUN_TIMEOUT_MS", "0.001")
	config.Timeout = 2 * time.Second
	provider, err = mailgun.New(config)
	if err != nil || provider.Probe(ctx) != nil {
		t.Fatal("the explicit timeout did not override the deployment timeout")
	}
}

func TestMailgunMatchesPublishedDeliveryRequest(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_MAILGUN_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript Mailgun provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published Mailgun provider")
	}
	const key, domain = "go-mailgun-reference-key", "sandbox-go-reference.mailgun.org"
	type messageWire struct {
		From, To, CC, BCC, ReplyTo, Subject, Text, HTML, TestMode string
		Filename, Attachment                                      string
	}
	seen := make(chan messageWire, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username, password, ok := r.BasicAuth()
		if r.Method != http.MethodPost || r.URL.Path != "/v3/"+domain+"/messages" || !ok || username != "api" || password != key || r.ParseMultipartForm(1<<20) != nil {
			t.Error("the Mailgun fixture received an unexpected request")
			w.WriteHeader(400)
			return
		}
		address := func(field string) string {
			mailbox, err := mail.ParseAddress(r.FormValue(field))
			if err != nil {
				t.Errorf("the Mailgun fixture could not parse %s", field)
				return ""
			}
			return mailbox.Address
		}
		attachment, header, err := r.FormFile("attachment")
		if err != nil {
			t.Error("the Mailgun fixture did not receive the attachment")
			w.WriteHeader(400)
			return
		}
		defer attachment.Close()
		content, err := io.ReadAll(io.LimitReader(attachment, 1024))
		if err != nil {
			t.Error("the Mailgun fixture could not read the attachment")
		}
		seen <- messageWire{From: address("from"), To: address("to"), CC: address("cc"), BCC: address("bcc"),
			ReplyTo: address("h:Reply-To"), Subject: r.FormValue("subject"), Text: r.FormValue("text"), HTML: r.FormValue("html"),
			TestMode: r.FormValue("o:testmode"), Filename: header.Filename, Attachment: string(content)}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"<go-reference@mock.mailgun.org>","message":"Queued. Thank you."}`)
	}))
	defer server.Close()
	provider, err := mailgun.New(mailgun.Config{APIKey: key, Domain: domain, BaseURL: server.URL})
	if err != nil {
		t.Fatal("could not initialize Go Mailgun transport")
	}
	message := exampleMessage()
	message.From.Address = "go-sender@" + domain
	message.To[0].Name = "Go recipient"
	message.Headers = nil
	message.Attachments[0].ContentID = ""
	actual, err := provider.SendMail(t.Context(), message)
	if err != nil {
		t.Fatal("Go did not pass the Mailgun delivery fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedMailgunProgram)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "MAILGUN_API_KEY=" + key, "MAILGUN_DOMAIN=" + domain, "MAILGUN_API_HOST=" + server.URL}
	output, err := command.Output()
	var reference emails.Result
	if err != nil || json.Unmarshal(output, &reference) != nil || !reflect.DeepEqual(actual, reference) {
		t.Fatal("Go and the published Mailgun implementation returned different delivery results")
	}
	if len(seen) != 2 {
		t.Fatal("both Mailgun providers must use the configured endpoint")
	}
	goWire, referenceWire := <-seen, <-seen
	if goWire != referenceWire || goWire.TestMode != "yes" || goWire.Attachment != "go-data" {
		t.Fatal("Go and the published Mailgun implementation sent different normalized fields")
	}
}

const publishedMailgunProgram = `
import {sendMail} from '@molecule/api-emails-mailgun';
const result=await sendMail({
  from:{address:'go-sender@'+process.env.MAILGUN_DOMAIN,name:'Go sender'},
  to:{address:'go-to@example.com',name:'Go recipient'},
  cc:'go-cc@example.com',bcc:'go-bcc@example.com',replyTo:'go-reply@example.com',
  subject:'go-email-verification',text:'go-text',html:'<p>go-html</p>',
  attachments:[{filename:'go-attachment.txt',content:Buffer.from('go-data'),contentType:'text/plain'}],
});
process.stdout.write(JSON.stringify(result));
`
