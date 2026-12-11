// Package sendgrid implements the SendGrid v3 Mail Send transport.
package sendgrid

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/mail"
	"os"
	"slices"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/emailwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey   string `json:"-"`
	BaseURL  string `json:"-"`
	Sandbox  bool
	Timeout  time.Duration
	HTTP     httpclient.Client `json:"-"`
	Registry *bond.Registry    `json:"-"`
}

func (Config) String() string     { return "SendGrid email configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	wire     vendorwire.Transport
	apiKey   string
	sandbox  bool
	registry *bond.Registry
}

var _ emails.Transport = (*Provider)(nil)

// SecretDefinitions describes the SendGrid Mail Send key for configuration reports.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key: "SENDGRID_API_KEY", Required: &required, HelpURL: "https://app.sendgrid.com/settings/api_keys", Example: "SG....",
		Description: "SendGrid API key — SendGrid → Settings → API Keys → Create API Key with Mail Send permission.",
	}}
}

func New(cfg Config) (*Provider, error) {
	deployment := os.Getenv("SENDGRID_BASE_URL")
	if deployment == "" {
		deployment = "https://api.sendgrid.com"
	}
	cfg.BaseURL, cfg.APIKey = vendorwire.ScopedAPIKey(cfg.BaseURL, deployment, cfg.APIKey, "SENDGRID_API_KEY", cfg.HTTP != nil)
	if cfg.APIKey == "" {
		service := secrets.New(nil)
		if err := service.Register(SecretDefinitions()...); err != nil {
			return nil, err
		}
		return nil, service.NotConfigured("SENDGRID_API_KEY", "email sending")
	}
	if !emailwire.OneLine(cfg.APIKey) {
		return nil, errors.New("sendgrid: invalid provider configuration")
	}
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 1 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, apiKey: cfg.APIKey, sandbox: cfg.Sandbox || os.Getenv("SENDGRID_TEST_MODE") == "true", registry: cfg.Registry}, nil
}

func (*Provider) String() string     { return "SendGrid email transport" }
func (p *Provider) GoString() string { return p.String() }

type address struct {
	Email string `json:"email"`
	Name  string `json:"name,omitempty"`
}

type personalization struct {
	To  []address `json:"to"`
	CC  []address `json:"cc,omitempty"`
	BCC []address `json:"bcc,omitempty"`
}

type content struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

type attachment struct {
	Filename    string `json:"filename"`
	Content     string `json:"content"`
	Type        string `json:"type,omitempty"`
	Disposition string `json:"disposition"`
	ContentID   string `json:"content_id,omitempty"`
}

type request struct {
	From             address           `json:"from"`
	ReplyTo          *address          `json:"reply_to,omitempty"`
	Subject          string            `json:"subject"`
	Personalizations []personalization `json:"personalizations"`
	Content          []content         `json:"content"`
	Attachments      []attachment      `json:"attachments,omitempty"`
	Headers          map[string]string `json:"headers,omitempty"`
	MailSettings     *settings         `json:"mail_settings,omitempty"`
}

type settings struct {
	SandboxMode sandboxMode `json:"sandbox_mode"`
}

type sandboxMode struct {
	Enable bool `json:"enable"`
}

func (p *Provider) SendMail(ctx context.Context, message emails.Message) (_ emails.Result, err error) {
	defer func() {
		if err != nil {
			p.reportFailure(ctx, err)
		}
	}()
	if err := emailwire.Validate(message); err != nil {
		return emails.Result{}, err
	}
	input := request{From: asAddress(message.From), Subject: message.Subject, Headers: message.Headers,
		Personalizations: []personalization{{To: asAddresses(message.To), CC: asAddresses(message.CC), BCC: asAddresses(message.BCC)}}}
	if message.ReplyTo != nil {
		value := asAddress(*message.ReplyTo)
		input.ReplyTo = &value
	}
	if message.Text != "" {
		input.Content = append(input.Content, content{Type: "text/plain", Value: message.Text})
	}
	if message.HTML != "" {
		input.Content = append(input.Content, content{Type: "text/html", Value: message.HTML})
	}
	for _, file := range message.Attachments {
		disposition := "attachment"
		if file.ContentID != "" {
			disposition = "inline"
		}
		input.Attachments = append(input.Attachments, attachment{Filename: file.Filename, Content: base64.StdEncoding.EncodeToString(file.Content),
			Type: file.MIMEType, Disposition: disposition, ContentID: file.ContentID})
	}
	if p.sandbox {
		input.MailSettings = &settings{SandboxMode: sandboxMode{Enable: true}}
	}
	response, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/v3/mail/send",
		Header: http.Header{"Authorization": {"Bearer " + p.apiKey}}, Body: input})
	if err != nil {
		return emails.Result{}, err
	}
	return emails.Result{Accepted: emailwire.Recipients(message.To), Rejected: []string{},
		MessageID: response.Header.Get("X-Message-Id"), Response: strconv.Itoa(response.Status)}, nil
}

func (p *Provider) reportFailure(ctx context.Context, err error) {
	name := "SendGridError"
	var upstream *vendorwire.Failure
	if errors.As(err, &upstream) && upstream.Status >= 300 && upstream.Status < 600 {
		name = "SendGridHttp" + strconv.Itoa(upstream.Status)
	}
	analytics.TrackBondFailure(ctx, p.registry, analytics.BondFailure{Bond: "emails-sendgrid", Operation: "send", ErrorName: name})
}

// Probe checks the key's Mail Send permission without sending mail.
func (p *Provider) Probe(ctx context.Context) error {
	response, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodGet, URL: "/v3/scopes",
		Header: http.Header{"Authorization": {"Bearer " + p.apiKey}}})
	if err != nil {
		return err
	}
	var access struct{ Scopes []string }
	if json.Unmarshal(response.Body, &access) != nil || access.Scopes == nil {
		return errors.New("sendgrid: invalid permission response")
	}
	if !slices.Contains(access.Scopes, "mail.send") {
		return errors.New("sendgrid: the API key does not have Mail Send permission")
	}
	return nil
}

func asAddress(value mail.Address) address { return address{Email: value.Address, Name: value.Name} }

func asAddresses(values []mail.Address) []address {
	result := make([]address, len(values))
	for i, value := range values {
		result[i] = asAddress(value)
	}
	return result
}
