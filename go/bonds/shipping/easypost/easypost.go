// Package easypost implements EasyPost shipping quotes, labels and tracking.
package easypost

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/shipping"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	APIKeyName = "EASYPOST_API_KEY"
	APIURLName = "EASYPOST_API_URL"
	DefaultURL = "https://api.easypost.com/v2"
)

var (
	ErrInput       = errors.New("easypost: invalid shipping input")
	ErrResponse    = errors.New("easypost: invalid provider response")
	ErrLabelWrites = errors.New("easypost: label purchases and refunds are disabled")
	ErrRate        = errors.New("easypost: selected rate and price must match the shipment")
	identifier     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	decimal        = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+)?$`)
	currency       = regexp.MustCompile(`^[A-Z]{3}$`)
	carriers       = []string{"usps", "ups", "fedex", "dhl_express", "dhl_ecommerce", "canada_post", "royal_mail",
		"australia_post", "aramex", "on_trac", "lasership", "amazon_mws"}
)

type Config struct {
	APIKey           string `json:"-"`
	BaseURL          string `json:"-"`
	AllowLabelWrites bool
	Timeout          time.Duration
	HTTP             httpclient.Client `json:"-"`
}

func (Config) String() string     { return "EasyPost shipping configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	config  Config
	secrets *secrets.Service
}

var _ shipping.Provider = (*Provider)(nil)

func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: APIKeyName, Required: &required,
		Description: "EasyPost API key — Copy the test or production API key from EasyPost → Account → API Keys.",
		HelpURL:     "https://app.easypost.com/account/api-keys", Example: "EZAK..."}}
}

func New(config Config) (*Provider, error) {
	if strings.ContainsAny(config.APIKey, "\x00\r\n:") {
		return nil, errors.New("easypost: invalid API key")
	}
	if config.BaseURL != "" || config.Timeout < 0 {
		base := config.BaseURL
		if base == "" {
			base = DefaultURL
		}
		if _, err := vendorwire.New(base, config.Timeout, config.HTTP); err != nil {
			return nil, err
		}
	}
	service := secrets.New(nil)
	if err := service.Register(SecretDefinitions()...); err != nil {
		return nil, err
	}
	return &Provider{config: config, secrets: service}, nil
}

func (*Provider) String() string     { return "EasyPost shipping provider" }
func (p *Provider) GoString() string { return p.String() }

func (*Provider) ListSupportedCarriers(ctx context.Context) ([]string, error) {
	return slices.Clone(carriers), ctx.Err()
}

func (p *Provider) call(ctx context.Context, method, path string, input, output any) error {
	deployment := os.Getenv(APIURLName)
	if deployment == "" {
		deployment = DefaultURL
	}
	base, key := vendorwire.ScopedAPIKey(p.config.BaseURL, deployment, p.config.APIKey, APIKeyName, p.config.HTTP != nil)
	if key == "" {
		return p.secrets.NotConfigured(APIKeyName, "shipping")
	}
	if strings.ContainsAny(key, "\x00\r\n:") {
		return errors.New("easypost: invalid API key")
	}
	client := p.config.HTTP
	if client == nil {
		var err error
		client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: p.config.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return err
		}
	}
	transport, err := vendorwire.New(base, p.config.Timeout, client)
	if err != nil {
		return err
	}
	auth := "Basic " + base64.StdEncoding.EncodeToString([]byte(key+":"))
	response, err := transport.Do(ctx, httpclient.Request{
		Method: method, URL: path, Body: input, Header: http.Header{"Authorization": {auth}, "Accept": {"application/json"}},
	})
	if err == nil && output != nil && json.Unmarshal(response.Body, output) != nil {
		return ErrResponse
	}
	return err
}
