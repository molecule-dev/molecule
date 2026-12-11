// Package stripeidentity implements Stripe Identity verification sessions.
package stripeidentity

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/kyc"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/stripewire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const sessionsPath = "/v1/identity/verification_sessions"

var (
	ErrConfig    = errors.New("stripe identity: provider configuration is required")
	ErrInput     = errors.New("stripe identity: invalid verification parameters")
	ErrResponse  = errors.New("stripe identity: invalid provider response")
	ErrSignature = errors.New("stripe identity: invalid webhook signature")
	ErrEvent     = errors.New("stripe identity: invalid or unsupported webhook event")
	sessionID    = regexp.MustCompile(`^vs_[A-Za-z0-9_]{1,157}$`)
	namespace    = regexp.MustCompile(`^[A-Za-z0-9_-]{0,16}$`)
	safeCode     = regexp.MustCompile(`^[a-z][a-z0-9_]{0,79}$`)
)

type Config struct {
	APIKey, WebhookSecret, BaseURL, APIVersion string
	// MetadataNamespace lets an isolated deployment group its reserved metadata keys.
	MetadataNamespace  string
	IncludeRawWebhook  bool
	Tolerance, Timeout time.Duration
	Clock              func() time.Time
	HTTP               httpclient.Client
}

type Provider struct {
	wire       vendorwire.Transport
	key        string
	webhook    string
	version    string
	prefix     string
	rawWebhook bool
	tolerance  time.Duration
	clock      func() time.Time
}

var _ kyc.Provider = (*Provider)(nil)

// SecretDefinitions declares the credentials used for Stripe Identity.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{stripewire.SecretKeyDefinition(), {
		Key:         "STRIPE_IDENTITY_WEBHOOK_SECRET",
		Description: "Stripe Identity webhook signing secret — Add a webhook endpoint for Identity events in the Stripe Dashboard and copy its signing secret.",
		HelpURL:     "https://dashboard.stripe.com/webhooks",
		Required:    &required,
		Example:     "whsec_...",
	}}
}

// APIError retains the status and a provider error code with no response body.
type APIError struct {
	Status int
	Code   string
	cause  error
}

func (e *APIError) Error() string {
	if e.Code == "" {
		return fmt.Sprintf("stripe identity request failed (HTTP %d)", e.Status)
	}
	return fmt.Sprintf("stripe identity request failed (HTTP %d, code %s)", e.Status, e.Code)
}

func (e *APIError) Unwrap() error { return e.cause }

func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("STRIPE_SECRET_KEY")
	}
	if cfg.WebhookSecret == "" {
		cfg.WebhookSecret = os.Getenv("STRIPE_IDENTITY_WEBHOOK_SECRET")
	}
	if cfg.APIKey == "" && cfg.WebhookSecret == "" || cfg.Tolerance < 0 || !namespace.MatchString(cfg.MetadataNamespace) ||
		strings.ContainsAny(cfg.APIKey+cfg.WebhookSecret+cfg.APIVersion, "\x00\r\n") {
		return nil, ErrConfig
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.stripe.com"
	}
	if cfg.APIVersion == "" {
		cfg.APIVersion = "2024-06-20"
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 15 * time.Second
	}
	if cfg.Tolerance == 0 {
		cfg.Tolerance = 5 * time.Minute
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 2 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, key: cfg.APIKey, webhook: cfg.WebhookSecret, version: cfg.APIVersion, prefix: cfg.MetadataNamespace,
		rawWebhook: cfg.IncludeRawWebhook, tolerance: cfg.Tolerance, clock: cfg.Clock}, nil
}

func (*Provider) String() string     { return "Stripe Identity verification provider" }
func (p *Provider) GoString() string { return p.String() }

type verification struct {
	ID        string               `json:"id"`
	URL       *string              `json:"url"`
	ExpiresAt int64                `json:"expires_at"`
	Type      kyc.VerificationType `json:"type"`
	Status    string               `json:"status"`
	Metadata  map[string]string    `json:"metadata"`
	LastError *struct {
		Code   string `json:"code"`
		Reason string `json:"reason"`
	} `json:"last_error"`
}

func (p *Provider) CreateVerificationSession(ctx context.Context, options kyc.CreateOptions) (kyc.Session, error) {
	if strings.TrimSpace(options.UserID) == "" || len(options.UserID) > 500 || !validType(options.Type) ||
		options.ReturnURL != "" && !safeURL(options.ReturnURL) || len(options.Metadata) > 48 ||
		len(options.IdempotencyKey) > 255 || strings.ContainsAny(options.IdempotencyKey, "\x00\r\n") {
		return kyc.Session{}, ErrInput
	}
	values := url.Values{"type": {string(options.Type)}}
	if options.ReturnURL != "" {
		values.Set("return_url", options.ReturnURL)
	}
	for key, value := range options.Metadata {
		if key == "" || len(key) > 40 || len(value) > 500 || strings.ContainsAny(key, "[]\x00\r\n") {
			return kyc.Session{}, ErrInput
		}
		values.Set("metadata["+key+"]", value)
	}
	values.Set("metadata["+p.prefix+"molecule_user_id]", options.UserID)
	values.Set("metadata["+p.prefix+"molecule_verification_type]", string(options.Type))
	var response verification
	if err := p.call(ctx, http.MethodPost, sessionsPath, nil, values, options.IdempotencyKey, &response); err != nil {
		return kyc.Session{}, err
	}
	if !sessionID.MatchString(response.ID) || response.URL != nil && !safeURL(*response.URL) {
		return kyc.Session{}, ErrResponse
	}
	result := kyc.Session{SessionID: response.ID, URL: response.URL}
	if response.ExpiresAt > 0 && response.ExpiresAt <= 253402300799 {
		stamp := time.Unix(response.ExpiresAt, 0).UnixMilli()
		result.ExpiresAt = &stamp
	}
	return result, nil
}

func (p *Provider) GetVerificationStatus(ctx context.Context, id string) (kyc.SessionStatus, error) {
	if !sessionID.MatchString(id) {
		return kyc.SessionStatus{}, ErrInput
	}
	var response verification
	if err := p.call(ctx, http.MethodGet, sessionsPath+"/"+id, nil, nil, "", &response); err != nil {
		return kyc.SessionStatus{}, err
	}
	return p.status(response, id)
}

func (p *Provider) CancelVerificationSession(ctx context.Context, id string) (kyc.SessionStatus, error) {
	if !sessionID.MatchString(id) {
		return kyc.SessionStatus{}, ErrInput
	}
	var response verification
	err := p.call(ctx, http.MethodPost, sessionsPath+"/"+id+"/cancel", nil, url.Values{}, "go-identity-cancel-"+id, &response)
	if err == nil {
		return p.status(response, id)
	}
	var upstream *vendorwire.Failure
	if errors.As(err, &upstream) && (upstream.Status == 400 || upstream.Status == 409) {
		if current, lookup := p.GetVerificationStatus(ctx, id); lookup == nil && current.Status == kyc.Canceled {
			return current, nil
		}
	}
	return kyc.SessionStatus{}, err
}

// Probe checks credential access to the identity service without submitting personal data.
func (p *Provider) Probe(ctx context.Context) error {
	return p.call(ctx, http.MethodGet, sessionsPath, url.Values{"limit": {"1"}}, nil, "", nil)
}

func (p *Provider) call(ctx context.Context, method, path string, query, form url.Values, key string, output any) error {
	if p.key == "" {
		return ErrConfig
	}
	request := httpclient.Request{Method: method, URL: path, Query: query,
		Header: http.Header{"Authorization": {"Bearer " + p.key}, "Stripe-Version": {p.version}, "Accept": {"application/json"}}}
	if form != nil {
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		request.Body = form.Encode()
	}
	if key != "" {
		request.Header.Set("Idempotency-Key", key)
	}
	response, err := p.wire.Do(ctx, request)
	var failure *vendorwire.Failure
	if errors.As(err, &failure) && failure.Status >= 400 {
		var body struct{ Error struct{ Code string } }
		_ = json.Unmarshal(response.Body, &body)
		code := body.Error.Code
		if !safeCode.MatchString(code) || strings.Contains(code, p.key) || p.webhook != "" && strings.Contains(code, p.webhook) {
			code = ""
		}
		return &APIError{Status: failure.Status, Code: code, cause: failure}
	}
	if err == nil && output != nil && json.Unmarshal(response.Body, output) != nil {
		return ErrResponse
	}
	return err
}

func (p *Provider) status(value verification, want string) (kyc.SessionStatus, error) {
	if !sessionID.MatchString(value.ID) || value.ID != want {
		return kyc.SessionStatus{}, ErrResponse
	}
	result := kyc.SessionStatus{SessionID: value.ID, Status: normalizeStatus(value.Status)}
	if validType(value.Type) {
		result.Type = value.Type
	}
	if value.LastError != nil {
		if safeCode.MatchString(value.LastError.Code) {
			result.LastErrorCode = value.LastError.Code
		}
		reason := value.LastError.Reason
		for _, secret := range []string{p.key, p.webhook} {
			if secret != "" {
				reason = strings.ReplaceAll(reason, secret, "[redacted]")
			}
		}
		if len(reason) <= 500 && !strings.ContainsAny(reason, "\x00\r\n") {
			result.LastErrorReason = reason
		}
	}
	return result, nil
}

func normalizeStatus(value string) kyc.Status {
	switch value {
	case "verified":
		return kyc.Verified
	case "canceled":
		return kyc.Canceled
	case "processing":
		return kyc.Processing
	case "requires_input", "requires_action":
		return kyc.RequiresInput
	default:
		return kyc.Pending
	}
}

func validType(value kyc.VerificationType) bool {
	return value == kyc.Document || value == kyc.IDNumber || value == kyc.Address
}

func safeURL(raw string) bool {
	target, err := url.Parse(raw)
	if err != nil || target.Hostname() == "" || target.User != nil {
		return false
	}
	host := target.Hostname()
	return target.Scheme == "https" || target.Scheme == "http" && (strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback())
}

func (p *Provider) ProcessWebhook(ctx context.Context, headers http.Header, payload []byte) (kyc.Event, error) {
	if err := ctx.Err(); err != nil {
		return kyc.Event{}, err
	}
	if p.webhook == "" {
		return kyc.Event{}, ErrConfig
	}
	var signatures []string
	for key, values := range headers {
		if strings.EqualFold(key, "Stripe-Signature") {
			signatures = append(signatures, values...)
		}
	}
	if len(signatures) != 1 || !stripewire.VerifySignature(payload, signatures[0], p.webhook, p.clock(), p.tolerance) {
		return kyc.Event{}, ErrSignature
	}
	var event struct {
		Type string
		Data struct{ Object verification }
	}
	if json.Unmarshal(payload, &event) != nil {
		return kyc.Event{}, ErrEvent
	}
	kind := mapEvent(event.Type)
	if kind == "" {
		return kyc.Event{}, ErrEvent
	}
	data := event.Data.Object
	status, err := p.status(data, data.ID)
	if err != nil {
		return kyc.Event{}, ErrEvent
	}
	result := kyc.Event{Type: kind, SessionID: status.SessionID, UserID: data.Metadata[p.prefix+"molecule_user_id"],
		VerificationType: status.Type, Metadata: data.Metadata, LastErrorCode: status.LastErrorCode, LastErrorReason: status.LastErrorReason}
	if p.rawWebhook {
		result.Raw = append(json.RawMessage(nil), payload...)
	}
	return result, nil
}

func mapEvent(value string) kyc.EventType {
	switch value {
	case "identity.verification_session.verified":
		return kyc.EventVerified
	case "identity.verification_session.requires_input":
		return kyc.EventRequiresInput
	case "identity.verification_session.canceled":
		return kyc.EventCanceled
	default:
		return ""
	}
}
