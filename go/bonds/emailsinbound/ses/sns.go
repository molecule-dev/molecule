// Package ses verifies AWS SNS notifications for SES inbound email.
package ses

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/inboundmail"
)

var (
	accountPattern = regexp.MustCompile(`^[0-9]{12}$`)
	snsHost        = regexp.MustCompile(`^sns\.[a-z]{2}(?:-gov)?-[a-z]+-[0-9]+\.amazonaws\.com(?:\.cn)?$`)
)

type Config struct {
	TopicARN  string           `json:"-"`
	AccountID string           `json:"-"`
	Outbound  emails.Transport `json:"-"`
}

func (Config) String() string     { return "SES inbound email configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the origin pins used to verify SNS notifications.
func SecretDefinitions() []secrets.Definition {
	const console = "https://console.aws.amazon.com/ses/"
	return []secrets.Definition{
		{Key: "AWS_SES_INBOUND_TOPIC_ARN", Description: "Approved SNS topic for inbound SES notifications", Required: new(false), HelpURL: console, Example: "arn:aws:sns:us-east-1:123456789012:ses-inbound"},
		{Key: "AWS_SES_INBOUND_ACCOUNT_ID", Description: "Approved AWS account when the deployment uses account-wide SNS verification", Required: new(false), HelpURL: console, Pattern: accountPattern.String(), Example: "123456789012"},
	}
}

type Provider struct {
	topic, account string
	outbound       emails.Transport
	client         *http.Client
	mu             sync.Mutex
	certificates   map[string]cachedCertificate
}

type cachedCertificate struct {
	key     *rsa.PublicKey
	expires time.Time
}

var _ emailsinbound.Provider = (*Provider)(nil)
var _ emailsinbound.ReplyProvider = (*Provider)(nil)

func New(config Config) *Provider {
	config.TopicARN = strings.TrimSpace(config.TopicARN)
	config.AccountID = strings.TrimSpace(config.AccountID)
	if config.TopicARN == "" && config.AccountID == "" {
		config.TopicARN = strings.TrimSpace(os.Getenv("AWS_SES_INBOUND_TOPIC_ARN"))
		config.AccountID = strings.TrimSpace(os.Getenv("AWS_SES_INBOUND_ACCOUNT_ID"))
	}
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	return &Provider{topic: config.TopicARN, account: config.AccountID, outbound: config.Outbound, client: client,
		certificates: make(map[string]cachedCertificate)}
}

func (*Provider) String() string     { return "SES inbound email provider" }
func (p *Provider) GoString() string { return p.String() }

type notification struct {
	Type             string
	MessageID        string `json:"MessageId"`
	Message          *string
	Subject          *string
	Timestamp        string
	TopicARN         string `json:"TopicArn"`
	Token            *string
	SubscribeURL     *string
	Signature        string
	SigningCertURL   string
	SignatureVersion string
}

func parseNotification(body []byte) (notification, error) {
	var message notification
	if len(body) > inboundmail.MaxRequestBytes || json.Unmarshal(body, &message) != nil ||
		message.Type == "" || message.MessageID == "" || message.Message == nil || message.Timestamp == "" ||
		message.Signature == "" || message.SigningCertURL == "" || message.SignatureVersion == "" {
		return notification{}, emailsinbound.ErrPayload
	}
	return message, nil
}

func topicAccount(topic string) string {
	parts := strings.SplitN(topic, ":", 6)
	if len(parts) != 6 || parts[0] != "arn" || parts[2] != "sns" || parts[3] == "" || parts[5] == "" || !accountPattern.MatchString(parts[4]) {
		return ""
	}
	return parts[4]
}

func (p *Provider) VerifySignature(ctx context.Context, _ http.Header, body []byte) (bool, error) {
	message, err := parseNotification(body)
	if err != nil {
		return false, nil
	}
	if p.topic == "" && p.account == "" {
		service := secrets.New(nil)
		_ = service.Register(SecretDefinitions()...)
		return false, service.NotConfigured("AWS_SES_INBOUND_TOPIC_ARN", "inbound email")
	}
	if (p.topic == "" || message.TopicARN != p.topic) && (p.account == "" || topicAccount(message.TopicARN) != p.account) {
		return false, nil
	}
	canonical, ok := message.canonical()
	if !ok || !allowedCertificateURL(message.SigningCertURL) {
		return false, nil
	}
	var hash crypto.Hash
	var digest []byte
	switch message.SignatureVersion {
	case "1":
		hash = crypto.SHA1
		value := sha1.Sum([]byte(canonical))
		digest = value[:]
	case "2":
		hash = crypto.SHA256
		value := sha256.Sum256([]byte(canonical))
		digest = value[:]
	default:
		return false, nil
	}
	signature, err := base64.StdEncoding.DecodeString(message.Signature)
	if err != nil || len(signature) == 0 {
		return false, nil
	}
	key := p.signingKey(ctx, message.SigningCertURL)
	return key != nil && rsa.VerifyPKCS1v15(key, hash, digest, signature) == nil, nil
}

func (m notification) canonical() (string, bool) {
	if m.TopicARN == "" {
		return "", false
	}
	var fields strings.Builder
	add := func(name, value string) {
		fields.WriteString(name)
		fields.WriteByte('\n')
		fields.WriteString(value)
		fields.WriteByte('\n')
	}
	add("Message", *m.Message)
	add("MessageId", m.MessageID)
	switch m.Type {
	case "SubscriptionConfirmation", "UnsubscribeConfirmation":
		if m.SubscribeURL == nil || m.Token == nil {
			return "", false
		}
		add("SubscribeURL", *m.SubscribeURL)
		add("Timestamp", m.Timestamp)
		add("Token", *m.Token)
	case "Notification":
		if m.Subject != nil {
			add("Subject", *m.Subject)
		}
		add("Timestamp", m.Timestamp)
	default:
		return "", false
	}
	add("TopicArn", m.TopicARN)
	add("Type", m.Type)
	return fields.String(), true
}

func allowedCertificateURL(raw string) bool {
	address, err := url.Parse(raw)
	return err == nil && address.Scheme == "https" && address.User == nil && address.RawQuery == "" && !address.ForceQuery &&
		address.Fragment == "" && (address.Port() == "" || address.Port() == "443") && snsHost.MatchString(strings.ToLower(address.Hostname())) &&
		strings.HasSuffix(strings.ToLower(address.Path), ".pem")
}

func (p *Provider) signingKey(ctx context.Context, path string) *rsa.PublicKey {
	now := time.Now()
	p.mu.Lock()
	cached := p.certificates[path]
	p.mu.Unlock()
	if cached.key != nil && now.Before(cached.expires) {
		return cached.key
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, path, nil)
	if err != nil {
		return nil
	}
	response, err := p.client.Do(request)
	if err != nil {
		return nil
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil
	}
	const maxCertificateBytes = 64 << 10
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxCertificateBytes+1))
	if err != nil || len(raw) > maxCertificateBytes {
		return nil
	}
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil || now.Before(certificate.NotBefore) || !now.Before(certificate.NotAfter) {
		return nil
	}
	key, ok := certificate.PublicKey.(*rsa.PublicKey)
	if !ok {
		return nil
	}
	expires := now.Add(time.Hour)
	if certificate.NotAfter.Before(expires) {
		expires = certificate.NotAfter
	}
	p.mu.Lock()
	if len(p.certificates) >= 32 {
		clear(p.certificates)
	}
	p.certificates[path] = cachedCertificate{key: key, expires: expires}
	p.mu.Unlock()
	return key
}

func (p *Provider) SupportsReply() bool { return p.outbound != nil }

func (p *Provider) ReplyTo(ctx context.Context, message emailsinbound.Message, reply emailsinbound.Reply) (emailsinbound.ReplyResult, error) {
	return inboundmail.DispatchReply(ctx, p.outbound, message, reply)
}
