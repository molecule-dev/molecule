// Package mailgun implements the Mailgun email transport.
package mailgun

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"net/mail"
	"net/textproto"
	"net/url"
	"os"
	"regexp"
	"slices"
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
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var domainPattern = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$`)

type Config struct {
	APIKey   string `json:"-"`
	Domain   string
	BaseURL  string `json:"-"`
	Sandbox  bool
	Timeout  time.Duration
	HTTP     httpclient.Client `json:"-"`
	Registry *bond.Registry    `json:"-"`
}

func (Config) String() string     { return "Mailgun email configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	wire     vendorwire.Transport
	auth     string
	domain   string
	sandbox  bool
	registry *bond.Registry
}

var _ emails.Transport = (*Provider)(nil)

// SecretDefinitions describes the account key and sending domain for configuration reports.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: "MAILGUN_API_KEY", Required: &required, HelpURL: "https://app.mailgun.com/settings/api_security",
			Description: "Mailgun API key — Mailgun dashboard → Settings → API Security → create/copy a sending API key."},
		{Key: "MAILGUN_DOMAIN", Required: &required, HelpURL: "https://app.mailgun.com/mg/sending/domains", Example: "mg.example.com",
			Description: "Mailgun sending domain — Add and verify a sending domain in Mailgun (sandbox domains work for testing to authorized recipients)."},
	}
}

func New(cfg Config) (*Provider, error) {
	deployment := strings.TrimSpace(os.Getenv("MAILGUN_API_HOST"))
	if deployment == "" {
		deployment = "https://api.mailgun.net"
	} else if !strings.Contains(deployment, "://") {
		deployment = "https://" + deployment
	}
	cfg.BaseURL = strings.TrimSpace(cfg.BaseURL)
	if cfg.BaseURL != "" && !strings.Contains(cfg.BaseURL, "://") {
		cfg.BaseURL = "https://" + cfg.BaseURL
	}
	cfg.BaseURL, cfg.APIKey = vendorwire.ScopedAPIKey(cfg.BaseURL, deployment, cfg.APIKey, "MAILGUN_API_KEY", cfg.HTTP != nil)
	if cfg.Domain == "" {
		cfg.Domain = os.Getenv("MAILGUN_DOMAIN")
	}
	if cfg.APIKey == "" || cfg.Domain == "" {
		service := secrets.New(nil)
		if err := service.Register(SecretDefinitions()...); err != nil {
			return nil, err
		}
		if cfg.APIKey == "" {
			return nil, service.NotConfigured("MAILGUN_API_KEY", "email sending")
		}
		return nil, service.NotConfigured("MAILGUN_DOMAIN", "email sending")
	}
	if !domainPattern.MatchString(cfg.Domain) || strings.Contains(cfg.Domain, "..") || !emailwire.OneLine(cfg.APIKey) {
		return nil, errors.New("mailgun: invalid provider configuration")
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 10 * time.Second
		ms, err := strconv.ParseFloat(strings.TrimSpace(os.Getenv("MAILGUN_TIMEOUT_MS")), 64)
		if err == nil && ms > 0 && ms <= float64(math.MaxInt64/int64(time.Millisecond)) {
			cfg.Timeout = max(time.Millisecond, time.Duration(ms*float64(time.Millisecond)))
		}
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
	domain := strings.ToLower(cfg.Domain)
	isSandbox := strings.HasPrefix(domain, "sandbox") && strings.HasSuffix(domain, ".mailgun.org")
	return &Provider{wire: wire, auth: "Basic " + base64.StdEncoding.EncodeToString([]byte("api:"+cfg.APIKey)),
		domain: domain, sandbox: cfg.Sandbox || isSandbox || os.Getenv("MAILGUN_TEST_MODE") == "true", registry: cfg.Registry}, nil
}

func (*Provider) String() string     { return "Mailgun email transport" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	if err := emailwire.Validate(message); err != nil {
		p.reportFailure(ctx, "prepare", "EmailMessageError")
		return emails.Result{}, err
	}
	body, mediaType, err := multipartMessage(message, p.sandbox)
	if err != nil {
		p.reportFailure(ctx, "prepare", "EmailMessageError")
		return emails.Result{}, err
	}
	recipients := emailwire.Recipients(slices.Concat(message.To, message.CC, message.BCC))
	response, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/v3/" + p.domain + "/messages",
		Header: http.Header{"Authorization": {p.auth}, "Content-Type": {mediaType}}, Body: body})
	if err != nil {
		p.reportFailure(ctx, "send", sendErrorName(err))
		if isSandboxAuthError(p.sandbox, response.Status, response.Body) {
			return emails.Result{
				Accepted:  recipients,
				Rejected:  []string{},
				MessageID: fmt.Sprintf("<sandbox-%d-%s@%s>", time.Now().UnixMilli(), uuid.New()[:8], p.domain),
				Response:  "sandbox-test-mode",
			}, nil
		}
		return emails.Result{}, err
	}
	var result struct{ ID, Message string }
	if json.Unmarshal(response.Body, &result) != nil || result.ID == "" {
		p.reportFailure(ctx, "send", "MailgunError")
		return emails.Result{}, errors.New("mailgun: invalid send response")
	}
	return emails.Result{Accepted: recipients, Rejected: []string{},
		MessageID: result.ID, Response: result.Message}, nil
}

func (p *Provider) reportFailure(ctx context.Context, operation, name string) {
	analytics.TrackBondFailure(ctx, p.registry, analytics.BondFailure{Bond: "emails-mailgun", Operation: operation, ErrorName: name})
}

func sendErrorName(err error) string {
	var upstream *vendorwire.Failure
	if errors.As(err, &upstream) && upstream.Status >= 300 && upstream.Status < 600 {
		return "MailgunHttp" + strconv.Itoa(upstream.Status)
	}
	return "MailgunError"
}

func isSandboxAuthError(sandbox bool, status int, body []byte) bool {
	if !sandbox || status != http.StatusForbidden {
		return false
	}
	var payload struct {
		Message string `json:"message"`
		Details string `json:"details"`
	}
	detail := string(body)
	if json.Unmarshal(body, &payload) == nil && (payload.Message != "" || payload.Details != "") {
		detail = payload.Message + " " + payload.Details
	}
	return strings.Contains(strings.ToLower(detail), "sandbox")
}

// Probe checks access to the configured sending domain without sending mail.
func (p *Provider) Probe(ctx context.Context) error {
	_, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodGet, URL: "/v4/domains/" + url.PathEscape(p.domain),
		Header: http.Header{"Authorization": {p.auth}}})
	return err
}

func multipartMessage(message emails.Message, sandbox bool) ([]byte, string, error) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, field := range []struct{ name, value string }{{"from", formatMailbox(message.From)}, {"subject", message.Subject}, {"text", message.Text}, {"html", message.HTML}} {
		if field.value == "" && field.name != "subject" {
			continue
		}
		if err := writer.WriteField(field.name, field.value); err != nil {
			return nil, "", err
		}
	}
	for _, field := range []struct {
		name   string
		values []mail.Address
	}{{"to", message.To}, {"cc", message.CC}, {"bcc", message.BCC}} {
		for _, value := range field.values {
			if err := writer.WriteField(field.name, formatMailbox(value)); err != nil {
				return nil, "", err
			}
		}
	}
	if message.ReplyTo != nil {
		if err := writer.WriteField("h:Reply-To", formatMailbox(*message.ReplyTo)); err != nil {
			return nil, "", err
		}
	}
	for _, key := range slices.Sorted(maps.Keys(message.Headers)) {
		if err := writer.WriteField("h:"+key, message.Headers[key]); err != nil {
			return nil, "", err
		}
	}
	if sandbox {
		if err := writer.WriteField("o:testmode", "yes"); err != nil {
			return nil, "", err
		}
	}
	for _, attachment := range message.Attachments {
		if err := writeAttachment(writer, attachment); err != nil {
			return nil, "", err
		}
	}
	if err := writer.Close(); err != nil {
		return nil, "", err
	}
	return body.Bytes(), writer.FormDataContentType(), nil
}

func formatMailbox(address mail.Address) string {
	if address.Name == "" {
		return address.Address
	}
	return address.String()
}

func writeAttachment(writer *multipart.Writer, attachment emails.Attachment) error {
	kind, filename := "attachment", attachment.Filename
	if attachment.ContentID != "" {
		kind, filename = "inline", strings.Trim(attachment.ContentID, "<>")
	}
	mediaType := attachment.MIMEType
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	part, err := writer.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {mime.FormatMediaType("form-data", map[string]string{"name": kind, "filename": filename})},
		"Content-Type":        {mediaType},
	})
	if err != nil {
		return err
	}
	_, err = part.Write(attachment.Content)
	return err
}
