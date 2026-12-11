// Package resend submits messages to the Resend email API.
package resend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/mail"
	"os"
	"regexp"
	"strconv"
	"strings"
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

const (
	DefaultBaseURL = "https://api.resend.com"
	KeyName        = "RESEND_API_KEY"
	SenderName     = "RESEND_FROM"
	BaseURLName    = "RESEND_BASE_URL"
)

type Config struct {
	APIKey   string `json:"-"`
	BaseURL  string
	From     string
	HTTP     httpclient.Client `json:"-"`
	Timeout  time.Duration
	Registry *bond.Registry `json:"-"`
}

func (Config) String() string     { return "Resend email configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	config  Config
	secrets *secrets.Service
}

var _ emails.Transport = (*Provider)(nil)

func SecretDefinitions() []secrets.Definition {
	required, optional := true, false
	return []secrets.Definition{
		{Key: KeyName, Description: "Resend API key — Resend → API Keys → Create API Key (Sending access is enough).",
			HelpURL: "https://resend.com/api-keys", Required: &required, Example: "re_...."},
		{Key: SenderName, Description: "Resend default sender — Optional. A from address on a domain verified in Resend → Domains; used when a message has no from address.",
			HelpURL: "https://resend.com/domains", Required: &optional, Example: "Acme <no-reply@example.com>"},
	}
}

func New(config Config) (*Provider, error) {
	service := secrets.New(nil)
	if err := service.Register(SecretDefinitions()...); err != nil {
		return nil, err
	}
	if config.APIKey != "" && !emailwire.OneLine(config.APIKey) {
		return nil, errors.New("resend: invalid API key configuration")
	}
	if config.BaseURL != "" || config.Timeout < 0 {
		base := configured(config.BaseURL, "", DefaultBaseURL)
		if _, err := vendorwire.New(base, config.Timeout, config.HTTP); err != nil {
			return nil, err
		}
	}
	return &Provider{config: config, secrets: service}, nil
}

func (*Provider) String() string     { return "Resend email transport" }
func (p *Provider) GoString() string { return p.String() }

type Attachment struct {
	Content     []byte `json:"content"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type,omitempty"`
	ContentID   string `json:"content_id,omitempty"`
}

type Request struct {
	From        string       `json:"from"`
	To          []string     `json:"to"`
	CC          []string     `json:"cc,omitempty"`
	BCC         []string     `json:"bcc,omitempty"`
	ReplyTo     string       `json:"reply_to,omitempty"`
	Subject     string       `json:"subject"`
	Text        string       `json:"text,omitempty"`
	HTML        string       `json:"html,omitempty"`
	Attachments []Attachment `json:"attachments,omitempty"`
}

type Response struct {
	Status int
	ID     string
}

type APIError struct {
	Status int
	Code   string
}

func (e *APIError) Error() string {
	if e.Code == "" {
		return fmt.Sprintf("Resend API error %d", e.Status)
	}
	return fmt.Sprintf("Resend API error %d (%s)", e.Status, e.Code)
}

var apiCode = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
var unquotedName = regexp.MustCompile("^[A-Za-z0-9 !#$%&'*+\\-/=?^_`{|}~.]*$")
var escapedName = strings.NewReplacer(`\`, `\\`, `"`, `\"`)
var linebreaks = regexp.MustCompile(`[\r\n]+`)

func cleanNames(message *emails.Message) {
	message.From.Name = strings.TrimSpace(linebreaks.ReplaceAllString(message.From.Name, " "))
	if message.ReplyTo != nil {
		reply := *message.ReplyTo
		reply.Name = strings.TrimSpace(linebreaks.ReplaceAllString(reply.Name, " "))
		message.ReplyTo = &reply
	}
	for _, target := range []*[]mail.Address{&message.To, &message.CC, &message.BCC} {
		list := append([]mail.Address(nil), (*target)...)
		for i := range list {
			list[i].Name = strings.TrimSpace(linebreaks.ReplaceAllString(list[i].Name, " "))
		}
		*target = list
	}
}

func address(value mail.Address) string {
	if value.Name == "" {
		return value.Address
	}
	name := value.Name
	if !unquotedName.MatchString(name) {
		name = `"` + escapedName.Replace(name) + `"`
	}
	return name + " <" + value.Address + ">"
}

func addresses(values []mail.Address) []string {
	out := make([]string, len(values))
	for i, value := range values {
		out[i] = address(value)
	}
	return out
}

func configured(explicit, key, fallback string) string {
	if explicit != "" {
		return explicit
	}
	if env := os.Getenv(key); env != "" {
		return env
	}
	return fallback
}

func (p *Provider) configuration() (string, string, error) {
	deployment := configured("", BaseURLName, DefaultBaseURL)
	base, key := vendorwire.ScopedAPIKey(p.config.BaseURL, deployment, p.config.APIKey, KeyName, p.config.HTTP != nil)
	if key == "" {
		return "", "", p.secrets.NotConfigured(KeyName, "email sending")
	}
	if !emailwire.OneLine(key) {
		return "", "", errors.New("resend: invalid API key configuration")
	}
	return base, key, nil
}

func (p *Provider) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	base, key, err := p.configuration()
	if err != nil {
		p.reportPreparationFailure(ctx)
		return emails.Result{}, err
	}
	input, err := p.prepareMail(message)
	if err != nil {
		p.reportPreparationFailure(ctx)
		return emails.Result{}, err
	}
	response, err := p.send(ctx, input, base, key)
	if err != nil {
		p.reportSendFailure(ctx, err)
		return emails.Result{}, err
	}
	return emails.Result{Accepted: emailwire.Recipients(message.To), Rejected: []string{},
		MessageID: response.ID, Response: strconv.Itoa(response.Status)}, nil
}

func (p *Provider) prepareMail(message emails.Message) (Request, error) {
	if strings.TrimSpace(message.From.Address) == "" {
		sender := strings.TrimSpace(configured(p.config.From, SenderName, ""))
		if sender == "" {
			return Request{}, p.secrets.NotConfigured(SenderName, "email sending")
		}
		parsed, err := mail.ParseAddress(sender)
		if err != nil || !emailwire.OneLine(sender) {
			return Request{}, errors.New("resend: invalid configured sender")
		}
		message.From = *parsed
	}
	cleanNames(&message)
	if err := emailwire.Validate(message); err != nil {
		return Request{}, err
	}
	input := Request{From: address(message.From), To: addresses(message.To), CC: addresses(message.CC), BCC: addresses(message.BCC),
		Subject: message.Subject, Text: message.Text, HTML: message.HTML}
	if message.ReplyTo != nil {
		input.ReplyTo = address(*message.ReplyTo)
	}
	for _, attachment := range message.Attachments {
		content := attachment.Content
		if content == nil {
			content = []byte{}
		}
		input.Attachments = append(input.Attachments, Attachment{
			Content: content, Filename: attachment.Filename, ContentType: attachment.MIMEType, ContentID: attachment.ContentID,
		})
	}
	return input, nil
}

// Send delivers a request in the native Resend wire format.
func (p *Provider) Send(ctx context.Context, input Request) (_ Response, err error) {
	defer func() {
		if err != nil {
			p.reportSendFailure(ctx, err)
		}
	}()
	base, key, err := p.configuration()
	if err != nil {
		return Response{}, err
	}
	for _, values := range [][]string{{input.From, input.ReplyTo, input.Subject}, input.To, input.CC, input.BCC} {
		for _, value := range values {
			if !emailwire.OneLine(value) {
				return Response{}, errors.New("resend: email addresses and subject must fit on one line")
			}
		}
	}
	return p.send(ctx, input, base, key)
}

func (p *Provider) reportPreparationFailure(ctx context.Context) {
	analytics.TrackBondFailure(ctx, p.config.Registry, analytics.BondFailure{
		Bond: "emails-resend", Operation: "prepare", ErrorName: "EmailConfigurationOrMessageError",
	})
}

func (p *Provider) reportSendFailure(ctx context.Context, err error) {
	name := "ResendError"
	var failure *APIError
	if errors.As(err, &failure) {
		name = "ResendHttp" + strconv.Itoa(failure.Status)
	}
	analytics.TrackBondFailure(ctx, p.config.Registry, analytics.BondFailure{
		Bond: "emails-resend", Operation: "send", ErrorName: name,
	})
}

func (p *Provider) send(ctx context.Context, input Request, base, key string) (Response, error) {
	client := p.config.HTTP
	if client == nil {
		var err error
		client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: p.config.Timeout, RejectRedirects: true, MaxResponseBytes: 1 << 20})
		if err != nil {
			return Response{}, err
		}
	}
	transport, err := vendorwire.New(base, p.config.Timeout, client)
	if err != nil {
		return Response{}, err
	}
	response, err := transport.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/emails",
		Header: http.Header{"Authorization": {"Bearer " + key}}, Body: input})
	if err != nil {
		if ctx.Err() != nil || response.Status == 0 {
			return Response{}, err
		}
		status := &APIError{Status: response.Status}
		var body struct {
			Name string `json:"name"`
		}
		if json.Unmarshal(response.Body, &body) == nil && apiCode.MatchString(body.Name) && !strings.Contains(body.Name, key) {
			status.Code = body.Name
		}
		return Response{}, status
	}
	var payload struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(response.Body, &payload) != nil || !emailwire.OneLine(payload.ID) || strings.Contains(payload.ID, key) {
		payload.ID = ""
	}
	return Response{Status: response.Status, ID: payload.ID}, nil
}
