// Package hellosign implements the Dropbox Sign v3 provider.
package hellosign

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/esign"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL = "https://api.hellosign.com/v3"
	APIKeyName     = "HELLOSIGN_API_KEY"
	documentLimit  = 25 << 20
)

var (
	ErrInput     = errors.New("hellosign: invalid signature request input")
	ErrResponse  = errors.New("hellosign: invalid provider response")
	ErrSignature = errors.New("hellosign: webhook signature verification failed")
	idPattern    = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,160}$`)
)

type Config struct {
	APIKey  string
	BaseURL string
	HTTP    httpclient.Client
	Timeout time.Duration
	// AllowLiveRequests permits real signature invitations. The default is vendor test mode.
	AllowLiveRequests bool
}

func (Config) String() string   { return "Dropbox Sign e-signature configuration" }
func (Config) GoString() string { return "Dropbox Sign e-signature configuration" }

type Provider struct {
	config  Config
	wire    vendorwire.Transport
	secrets *secrets.Service
}

var _ esign.Provider = (*Provider)(nil)

func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: APIKeyName, Required: &required,
		Description: "Dropbox Sign (HelloSign) API key — Generate an API key in Dropbox Sign → Account settings → API.",
		HelpURL:     "https://app.hellosign.com/home/myAccount#api"}}
}

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = DefaultBaseURL
	}
	if strings.ContainsAny(config.APIKey, "\x00\r\n:") {
		return nil, ErrInput
	}
	if config.HTTP == nil {
		var err error
		config.HTTP, err = nethttp.New(nethttp.Config{BaseURL: config.BaseURL, Timeout: config.Timeout, MaxResponseBytes: documentLimit, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(config.BaseURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, err
	}
	service := secrets.New(nil)
	if err := service.Register(SecretDefinitions()...); err != nil {
		return nil, err
	}
	return &Provider{config: config, wire: wire, secrets: service}, nil
}

func (*Provider) String() string     { return "Dropbox Sign e-signature provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) apiKey() (string, error) {
	key := p.config.APIKey
	if key == "" {
		key = os.Getenv(APIKeyName)
	}
	if key == "" {
		return "", p.secrets.NotConfigured(APIKeyName, "e-signature requests")
	}
	if strings.ContainsAny(key, "\x00\r\n:") {
		return "", ErrInput
	}
	return key, nil
}

func (p *Provider) call(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	key, err := p.apiKey()
	if err != nil {
		return httpclient.Response{}, err
	}
	if request.Header == nil {
		request.Header = make(http.Header)
	}
	request.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(key+":")))
	return p.wire.Do(ctx, request)
}

type signer struct {
	Name     string `json:"signer_name"`
	Email    string `json:"signer_email_address"`
	Role     string `json:"signer_role"`
	Status   string `json:"status_code"`
	SignedAt *int64 `json:"signed_at"`
}

type request struct {
	ID         string   `json:"signature_request_id"`
	Complete   bool     `json:"is_complete"`
	Declined   bool     `json:"is_declined"`
	Failed     bool     `json:"has_error"`
	Signatures []signer `json:"signatures"`
}

func signerStatus(status string) esign.SignerStatus {
	switch status {
	case "signed":
		return esign.SignerSigned
	case "declined", "on_hold":
		return esign.SignerDeclined
	case "expired":
		return esign.SignerExpired
	default:
		return esign.SignerPending
	}
}

func normalize(result httpclient.Response) (esign.SignatureRequest, error) {
	var wrapper struct {
		Request request `json:"signature_request"`
	}
	if json.Unmarshal(result.Body, &wrapper) != nil || !idPattern.MatchString(wrapper.Request.ID) {
		return esign.SignatureRequest{}, ErrResponse
	}
	raw := wrapper.Request
	status := esign.AwaitingSignatures
	switch {
	case raw.Declined:
		status = esign.Declined
	case raw.Complete:
		status = esign.Signed
	case raw.Failed:
		status = esign.Cancelled
	}
	response := esign.SignatureRequest{ID: raw.ID, Status: status, Signers: make([]esign.SignerWithStatus, 0, len(raw.Signatures))}
	for _, value := range raw.Signatures {
		signer := esign.SignerWithStatus{Signer: esign.Signer{Name: value.Name, Email: value.Email, Role: value.Role}, Status: signerStatus(value.Status)}
		if value.SignedAt != nil && *value.SignedAt >= 0 && *value.SignedAt <= 253402300799 {
			signer.SignedAt = time.Unix(*value.SignedAt, 0).UTC().Format("2006-01-02T15:04:05.000Z")
			if status == esign.Signed && signer.SignedAt > response.SignedAt {
				response.SignedAt = signer.SignedAt
			}
		}
		response.Signers = append(response.Signers, signer)
	}
	return response, nil
}

func (p *Provider) GetSignatureRequest(ctx context.Context, id string) (esign.SignatureRequest, error) {
	if !idPattern.MatchString(id) {
		return esign.SignatureRequest{}, ErrInput
	}
	result, err := p.call(ctx, httpclient.Request{Method: http.MethodGet, URL: "/signature_request/" + id})
	if err != nil {
		return esign.SignatureRequest{}, err
	}
	return normalize(result)
}

func (p *Provider) CancelSignatureRequest(ctx context.Context, id string) error {
	if !idPattern.MatchString(id) {
		return ErrInput
	}
	_, err := p.call(ctx, httpclient.Request{Method: http.MethodPost, URL: "/signature_request/cancel/" + id})
	return err
}

func (p *Provider) GetSignedDocument(ctx context.Context, id string) ([]byte, error) {
	if !idPattern.MatchString(id) {
		return nil, ErrInput
	}
	result, err := p.call(ctx, httpclient.Request{
		Method: http.MethodGet, URL: "/signature_request/files/" + id, Query: url.Values{"file_type": {"pdf"}},
	})
	if err != nil {
		return nil, err
	}
	if len(result.Body) == 0 || len(result.Body) > documentLimit {
		return nil, ErrResponse
	}
	return result.Body, nil
}
