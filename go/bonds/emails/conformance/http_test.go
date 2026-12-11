package conformance_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
	"github.com/molecule-dev/molecule/go/bonds/emails/sendgrid"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func exampleMessage() emails.Message {
	return emails.Message{
		From: mail.Address{Name: "Go sender", Address: "go-sender@example.com"},
		To:   []mail.Address{{Address: "go-to@example.com"}}, CC: []mail.Address{{Address: "go-cc@example.com"}},
		BCC: []mail.Address{{Address: "go-bcc@example.com"}}, ReplyTo: &mail.Address{Address: "go-reply@example.com"},
		Subject: "go-email-verification", Text: "go-text", HTML: "<p>go-html</p>",
		Headers:     map[string]string{"In-Reply-To": "<go-thread@example.com>"},
		Attachments: []emails.Attachment{{Filename: "go-attachment.txt", ContentID: "go-inline", Content: []byte("go-data"), MIMEType: "text/plain"}},
	}
}

func TestEmailVendorCredentialsStayScoped(t *testing.T) {
	const key = "go-private-vendor-fixture"
	var requests atomic.Int32
	configured := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		switch r.URL.Path {
		case "/v4/domains/go-mail.example.com":
			name, credential, ok := r.BasicAuth()
			if !ok || name != "api" || credential != key {
				t.Error("Mailgun did not use its configured deployment credential")
			}
		case "/v3/scopes":
			if r.Header.Get("Authorization") != "Bearer "+key {
				t.Error("SendGrid did not use its configured deployment credential")
			}
			_, _ = io.WriteString(w, `{"scopes":["mail.send"]}`)
			return
		default:
			t.Error("the fixture received an unexpected route")
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer configured.Close()
	t.Setenv("MAILGUN_API_HOST", configured.URL)
	t.Setenv("MAILGUN_API_KEY", key)
	t.Setenv("MAILGUN_DOMAIN", "go-mail.example.com")
	t.Setenv("SENDGRID_BASE_URL", configured.URL)
	t.Setenv("SENDGRID_API_KEY", key)
	mail, err := mailgun.New(mailgun.Config{BaseURL: configured.URL + "/"})
	if err != nil || mail.Probe(t.Context()) != nil {
		t.Fatal("Mailgun rejected the configured first-party endpoint")
	}
	grid, err := sendgrid.New(sendgrid.Config{BaseURL: configured.URL + "/"})
	if err != nil || grid.Probe(t.Context()) != nil {
		t.Fatal("SendGrid rejected the configured first-party endpoint")
	}
	client, err := nethttp.New(nethttp.Config{BaseURL: configured.URL})
	if err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{"https://example.invalid", configured.URL + "/go-other-scope"} {
		if _, err := mailgun.New(mailgun.Config{BaseURL: endpoint}); err == nil || !strings.Contains(err.Error(), "MAILGUN_API_KEY") {
			t.Fatal("Mailgun accepted deployment credentials for a caller-supplied endpoint")
		}
		if _, err := sendgrid.New(sendgrid.Config{BaseURL: endpoint}); err == nil || !strings.Contains(err.Error(), "SENDGRID_API_KEY") {
			t.Fatal("SendGrid accepted deployment credentials for a caller-supplied endpoint")
		}
	}
	if _, err := mailgun.New(mailgun.Config{HTTP: client}); err == nil || !strings.Contains(err.Error(), "MAILGUN_API_KEY") {
		t.Fatal("Mailgun accepted deployment credentials on an injected transport")
	}
	if _, err := sendgrid.New(sendgrid.Config{HTTP: client}); err == nil || !strings.Contains(err.Error(), "SENDGRID_API_KEY") {
		t.Fatal("SendGrid accepted deployment credentials on an injected transport")
	}
	if requests.Load() != 2 {
		t.Fatal("configuration checks contacted an unexpected endpoint")
	}
	for _, config := range []any{
		mailgun.Config{APIKey: key, BaseURL: "https://go-user:" + key + "@example.invalid"},
		sendgrid.Config{APIKey: key, BaseURL: "https://go-user:" + key + "@example.invalid"},
	} {
		serialized, err := json.Marshal(config)
		if err != nil || strings.Contains(string(serialized), key) || strings.Contains(fmt.Sprintf("%v %#v", config, config), key) {
			t.Fatal("email diagnostics exposed a configured credential")
		}
	}
}

func TestSendGridScopeProbeRequiresMailSend(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v3/scopes" {
			t.Error("a read-only credential probe reached an unexpected route")
		}
		_, _ = io.WriteString(w, `{"scopes":["stats.read"]}`)
	}))
	defer server.Close()
	p, err := sendgrid.New(sendgrid.Config{APIKey: "go-sendgrid-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Probe(t.Context()); err == nil || !strings.Contains(err.Error(), "Mail Send permission") {
		t.Fatal("a read-only API key passed the mail-sending credential check")
	}
}

func TestEmailVendorMissingConfigurationIncludesSetup(t *testing.T) {
	t.Setenv("MAILGUN_API_KEY", "")
	t.Setenv("MAILGUN_DOMAIN", "")
	t.Setenv("SENDGRID_API_KEY", "")
	_, noMailgunKey := mailgun.New(mailgun.Config{})
	_, noMailgunDomain := mailgun.New(mailgun.Config{APIKey: "go-fixture"})
	_, noSendGridKey := sendgrid.New(sendgrid.Config{})
	for _, test := range []struct {
		err       error
		key, help string
	}{
		{noMailgunKey, "MAILGUN_API_KEY", "https://app.mailgun.com/settings/api_security"},
		{noMailgunDomain, "MAILGUN_DOMAIN", "https://app.mailgun.com/mg/sending/domains"},
		{noSendGridKey, "SENDGRID_API_KEY", "https://app.sendgrid.com/settings/api_keys"},
	} {
		var setup *secrets.ConfigError
		if !errors.As(test.err, &setup) || setup.StatusCode() != http.StatusServiceUnavailable ||
			setup.ErrorKey() != "config.notConfigured" || !strings.Contains(setup.Error(), test.key) || !strings.Contains(setup.Error(), test.help) {
			t.Errorf("the %s diagnostic did not identify its missing setting and setup link", test.key)
		}
	}
}

func TestMailgunProtocol(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username, fixture, ok := r.BasicAuth()
		if !ok || username != "api" || fixture != "go-fixture" {
			t.Error("Mailgun authorization wire did not match")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v4/domains/go-mail.example.com":
			w.WriteHeader(200)
		case "POST /v3/go-mail.example.com/messages":
			if r.ParseMultipartForm(1<<20) != nil || r.FormValue("o:testmode") != "yes" || r.FormValue("subject") != "go-email-verification" ||
				!strings.Contains(r.FormValue("bcc"), "go-bcc@example.com") || !strings.Contains(r.FormValue("h:Reply-To"), "go-reply@example.com") ||
				r.FormValue("h:In-Reply-To") != "<go-thread@example.com>" {
				t.Error("Mailgun fields, recipient routing or sandbox mode did not match")
			}
			file, header, err := r.FormFile("inline")
			if err != nil {
				t.Error("Mailgun inline attachment was missing")
			} else {
				data, _ := io.ReadAll(file)
				_ = file.Close()
				if string(data) != "go-data" || header.Filename != "go-inline" || header.Header.Get("Content-Type") != "text/plain" {
					t.Error("Mailgun inline attachment metadata changed")
				}
			}
			_, _ = w.Write([]byte(`{"id":"go-mailgun-message","message":"Queued. Thank you."}`))
		default:
			t.Error("unexpected Mailgun endpoint")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	p, err := mailgun.New(mailgun.Config{APIKey: "go-fixture", BaseURL: server.URL, Domain: "go-mail.example.com", Sandbox: true})
	if err != nil || p.Probe(t.Context()) != nil {
		t.Fatal("Mailgun domain probe did not authenticate")
	}
	result, err := p.SendMail(t.Context(), exampleMessage())
	if err != nil || !slices.Equal(result.Accepted, []string{"go-to@example.com", "go-cc@example.com", "go-bcc@example.com"}) || result.MessageID != "go-mailgun-message" {
		t.Fatal("Mailgun did not map successful delivery acceptance")
	}
}

func TestSendGridProtocol(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			From             struct{ Email, Name string }
			Personalizations []struct{ To, CC, BCC []struct{ Email string } }
			Content          []struct{ Type, Value string }
			Attachments      []struct {
				Content     []byte
				Disposition string
				ContentID   string `json:"content_id"`
			}
			ReplyTo      struct{ Email string } `json:"reply_to"`
			Headers      map[string]string
			MailSettings struct {
				SandboxMode struct{ Enable bool } `json:"sandbox_mode"`
			} `json:"mail_settings"`
		}
		if r.Method != "POST" || r.URL.Path != "/v3/mail/send" || r.Header.Get("Authorization") != "Bearer go-fixture" ||
			json.NewDecoder(r.Body).Decode(&request) != nil || request.From.Email != "go-sender@example.com" || request.From.Name != "Go sender" ||
			len(request.Personalizations) != 1 || len(request.Personalizations[0].BCC) != 1 || request.Personalizations[0].BCC[0].Email != "go-bcc@example.com" ||
			len(request.Content) != 2 || request.Content[0].Type != "text/plain" || request.Content[1].Type != "text/html" ||
			len(request.Attachments) != 1 || string(request.Attachments[0].Content) != "go-data" || request.Attachments[0].Disposition != "inline" ||
			request.Attachments[0].ContentID != "go-inline" || request.ReplyTo.Email != "go-reply@example.com" || !request.MailSettings.SandboxMode.Enable ||
			request.Headers["In-Reply-To"] != "<go-thread@example.com>" {
			t.Error("SendGrid body, attachment, header, or sandbox mode did not match")
		}
		w.Header().Set("X-Message-Id", "go-sendgrid-message")
		w.WriteHeader(202)
	}))
	defer server.Close()
	p, err := sendgrid.New(sendgrid.Config{APIKey: "go-fixture", BaseURL: server.URL, Sandbox: true})
	if err != nil {
		t.Fatal("SendGrid fixture could not initialize")
	}
	result, err := p.SendMail(t.Context(), exampleMessage())
	if err != nil || !slices.Equal(result.Accepted, []string{"go-to@example.com"}) || result.MessageID != "go-sendgrid-message" || result.Response != "202" {
		t.Fatal("SendGrid did not map successful delivery acceptance")
	}
	invalid := exampleMessage()
	invalid.Subject = "go-subject\r\nInjected: go-invalid"
	if _, err := p.SendMail(t.Context(), invalid); err == nil {
		t.Fatal("SendGrid accepted an invalid subject")
	}
}

func TestMailgunCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_EMAIL_VENDORS") != "1" || os.Getenv("MAILGUN_API_KEY") == "" {
		t.Skip("Mailgun live credentials are opt-in")
	}
	provider, err := mailgun.New(mailgun.Config{Sandbox: true})
	if err != nil {
		t.Fatal("configured Mailgun fixture could not initialize")
	}
	if err := provider.Probe(t.Context()); err != nil {
		t.Fatalf("Mailgun domain credential check failed: %v", err)
	}
}

func TestMailgunSandboxLive(t *testing.T) {
	domain := os.Getenv("MAILGUN_DOMAIN")
	if os.Getenv("MOLECULE_TEST_EMAIL_VENDORS") != "1" || os.Getenv("MAILGUN_API_KEY") == "" || domain == "" {
		t.Skip("Mailgun sandbox verification is opt-in")
	}
	provider, err := mailgun.New(mailgun.Config{Domain: domain, Sandbox: true})
	if err != nil {
		t.Fatal("configured Mailgun fixture could not initialize")
	}
	recipient := os.Getenv("MOLECULE_TEST_MAILGUN_TO")
	if recipient == "" {
		recipient = "go-sandbox@example.com"
	}
	message := emails.Message{From: mail.Address{Address: "postmaster@" + domain},
		To: []mail.Address{{Address: recipient}}, Subject: "go-mailgun-sandbox-verification", Text: "go-testmode-fixture"}
	result, err := provider.SendMail(t.Context(), message)
	if err != nil || len(result.Accepted) != 1 || result.MessageID == "" {
		t.Fatalf("Mailgun test-mode validation failed: %v", err)
	}
}

func TestSendGridSandboxLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_EMAIL_VENDORS") != "1" || os.Getenv("SENDGRID_API_KEY") == "" {
		t.Skip("SendGrid sandbox verification is opt-in")
	}
	provider, err := sendgrid.New(sendgrid.Config{Sandbox: true})
	if err != nil {
		t.Fatal("configured SendGrid fixture could not initialize")
	}
	message := exampleMessage()
	if sender := os.Getenv("MOLECULE_TEST_SENDGRID_FROM"); sender != "" {
		message.From.Address = sender
	}
	result, err := provider.SendMail(t.Context(), message)
	if err != nil || result.Response != "200" || len(result.Accepted) != 1 || result.MessageID != "" {
		t.Fatalf("SendGrid sandbox request was not validated: %v", err)
	}
}

func TestSendGridCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_EMAIL_VENDORS") != "1" || os.Getenv("SENDGRID_API_KEY") == "" {
		t.Skip("SendGrid live credentials are opt-in")
	}
	provider, err := sendgrid.New(sendgrid.Config{Sandbox: true})
	if err != nil {
		t.Fatal("configured SendGrid fixture could not initialize")
	}
	if err := provider.Probe(t.Context()); err != nil {
		t.Fatalf("SendGrid scope credential verification failed: %v", err)
	}
}
