// Package agentmail accepts signed AgentMail events and dispatches threaded replies.
package agentmail

import (
	"container/list"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL      = "https://api.agentmail.to"
	RegionalBaseURL     = "https://api.agentmail.eu"
	DefaultReplayWindow = 5 * time.Minute
	APIRequestTimeout   = 15 * time.Second
	DownloadTimeout     = time.Minute
	maxWebhookBytes     = 16 << 20
	maxAttachmentBytes  = 32 << 20
	inboxMemoLimit      = 1000
)

type Config struct {
	APIKey       string `json:"-"`
	SigningKey   string `json:"-"`
	InboxID      string `json:"-"`
	BaseURL      string `json:"-"`
	ReplayWindow time.Duration
	Client       httpclient.Client `json:"-"`
	Downloads    *http.Client      `json:"-"`
	Now          func() time.Time  `json:"-"`
}

func (Config) String() string     { return "AgentMail inbound email configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes AgentMail credentials and optional inbox settings.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "AGENTMAIL_API_KEY", Description: "AgentMail API key for message hydration and replies", HelpURL: "https://console.agentmail.to"},
		{Key: "AGENTMAIL_WEBHOOK_SECRET", Description: "Signing secret of the AgentMail inbound webhook", HelpURL: "https://docs.agentmail.to/webhook-verification"},
		{Key: "AGENTMAIL_INBOX_ID", Description: "Inbox authorized for inbound webhooks and replies", Required: new(false)},
		{Key: "AGENTMAIL_BASE_URL", Description: "AgentMail API endpoint for the inbox region", Required: new(false), Default: new(DefaultBaseURL)},
		{Key: "AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS", Description: "Maximum accepted age in seconds of a signed webhook", Required: new(false), Example: "300"},
	}
}

type Provider struct {
	apiKey      string
	signingKey  []byte
	hasSecret   bool
	inboxID     string
	window      time.Duration
	now         func() time.Time
	api         vendorwire.Transport
	downloads   *http.Client
	downloadURL string
	mu          sync.Mutex
	memo        map[string]*list.Element
	oldest      list.List
}

type binding struct {
	message string
	inbox   string
}

var (
	_ emailsinbound.Provider      = (*Provider)(nil)
	_ emailsinbound.ReplyProvider = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("AGENTMAIL_BASE_URL")
		if config.BaseURL == "" {
			config.BaseURL = DefaultBaseURL
		}
	}
	config.BaseURL = strings.TrimRight(config.BaseURL, "/")
	if config.Client == nil && (config.BaseURL == DefaultBaseURL || config.BaseURL == RegionalBaseURL) {
		if config.APIKey == "" {
			config.APIKey = os.Getenv("AGENTMAIL_API_KEY")
		}
		if config.SigningKey == "" {
			config.SigningKey = os.Getenv("AGENTMAIL_WEBHOOK_SECRET")
		}
		if config.InboxID == "" {
			config.InboxID = os.Getenv("AGENTMAIL_INBOX_ID")
		}
	}
	if config.ReplayWindow <= 0 {
		config.ReplayWindow = DefaultReplayWindow
		if value, err := strconv.ParseUint(os.Getenv("AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS"), 10, 32); err == nil && value > 0 {
			config.ReplayWindow = time.Duration(value) * time.Second
		}
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	wire, err := vendorwire.NewWithoutRedirects(config.BaseURL, APIRequestTimeout, config.Client)
	if err != nil {
		return nil, err
	}
	downloads := http.Client{}
	if config.Downloads != nil {
		downloads = *config.Downloads
	}
	downloads.Jar = nil
	downloads.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Provider{
		apiKey: config.APIKey, hasSecret: config.SigningKey != "",
		signingKey: decodeBase64(strings.TrimPrefix(strings.TrimSpace(config.SigningKey), "whsec_")),
		inboxID:    strings.TrimSpace(config.InboxID), now: config.Now, window: config.ReplayWindow, api: wire,
		downloads: &downloads, downloadURL: config.BaseURL, memo: make(map[string]*list.Element),
	}, nil
}

func (*Provider) String() string      { return "AgentMail inbound email provider" }
func (p *Provider) GoString() string  { return p.String() }
func (*Provider) SupportsReply() bool { return true }

func decodeBase64(value string) []byte {
	for _, encoding := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if data, err := encoding.DecodeString(value); err == nil {
			return data
		}
	}
	return nil
}

func signingHeader(headers http.Header, prop string, all bool) string {
	for _, prefix := range []string{"svix-", "webhook-"} {
		for name, values := range headers {
			if strings.EqualFold(name, prefix+prop) && len(values) != 0 {
				if all {
					return strings.Join(values, " ")
				}
				return values[0]
			}
		}
	}
	return ""
}

func (p *Provider) VerifySignature(ctx context.Context, headers http.Header, body []byte) (bool, error) {
	if !p.hasSecret {
		return false, secrets.New(nil).NotConfigured("AGENTMAIL_WEBHOOK_SECRET", "inbound email")
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if len(p.signingKey) == 0 || len(body) > maxWebhookBytes {
		return false, nil
	}
	id := signingHeader(headers, "id", false)
	stamp := signingHeader(headers, "timestamp", false)
	if id == "" || len(id) > 1024 || stamp == "" || strings.Trim(stamp, "0123456789") != "" {
		return false, nil
	}
	unix, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil || unix < 0 {
		return false, nil
	}
	date := time.Unix(unix, 0)
	now := p.now().Truncate(time.Second)
	if date.Sub(now) > p.window || now.Sub(date) > p.window {
		return false, nil
	}
	mac := hmac.New(sha256.New, p.signingKey)
	_, _ = fmt.Fprintf(mac, "%s.%s.", id, stamp)
	_, _ = mac.Write(body)
	expected := mac.Sum(nil)
	for _, entry := range strings.Fields(signingHeader(headers, "signature", true)) {
		version, signature, ok := strings.Cut(entry, ",")
		if ok && version == "v1" && hmac.Equal(decodeBase64(signature), expected) {
			return true, nil
		}
	}
	return false, nil
}

func (p *Provider) remember(id, inbox string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if entry := p.memo[id]; entry != nil {
		entry.Value = binding{message: id, inbox: inbox}
		return
	}
	if p.oldest.Len() >= inboxMemoLimit {
		entry := p.oldest.Front()
		delete(p.memo, entry.Value.(binding).message)
		p.oldest.Remove(entry)
	}
	p.memo[id] = p.oldest.PushBack(binding{message: id, inbox: inbox})
}

func (p *Provider) replyInbox(id string) string {
	if p.inboxID != "" {
		return p.inboxID
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if entry := p.memo[id]; entry != nil {
		return entry.Value.(binding).inbox
	}
	return ""
}
