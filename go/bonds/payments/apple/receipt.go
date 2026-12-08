// Package apple authenticates App Store receipts and server notifications.
package apple

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultProductionURL = "https://buy.itunes.apple.com/verifyReceipt"
	DefaultSandboxURL    = "https://sandbox.itunes.apple.com/verifyReceipt"
)

const maxReceiptBytes = 1 << 20

var ErrUpstream = errors.New("Apple receipts: upstream request failed")

type Config struct {
	SharedSecret  string
	BundleID      string
	AppAppleID    int64
	ProductionURL string
	SandboxURL    string
	AllowSandbox  bool
	Timeout       time.Duration
	HTTP          httpclient.Client
	Clock         func() time.Time
}

type Provider struct {
	config     Config
	production vendorwire.Endpoint
	sandbox    vendorwire.Endpoint
	verifyJWS  func(string, time.Time) ([]byte, error)
}

var _ payments.Verifier = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.ProductionURL == "" {
		config.ProductionURL = DefaultProductionURL
	}
	if config.SandboxURL == "" {
		config.SandboxURL = DefaultSandboxURL
	}
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	if config.HTTP == nil {
		var err error
		config.HTTP, err = nethttp.New(nethttp.Config{Timeout: config.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return nil, payments.ErrProviderConfig
		}
	}
	production, err := vendorwire.NewEndpoint(config.ProductionURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, payments.ErrProviderConfig
	}
	sandbox, err := vendorwire.NewEndpoint(config.SandboxURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, payments.ErrProviderConfig
	}
	root, err := signingRoot()
	if err != nil {
		return nil, payments.ErrProviderConfig
	}
	return &Provider{config: config, production: production, sandbox: sandbox,
		verifyJWS: func(payload string, now time.Time) ([]byte, error) { return verifySigned(payload, root, now) }}, nil
}

func (*Provider) String() string     { return "Apple App Store payments provider" }
func (p *Provider) GoString() string { return p.String() }

type Purchase struct {
	ProductID             string `json:"product_id"`
	OriginalTransactionID string `json:"original_transaction_id"`
	TransactionID         string `json:"transaction_id"`
	ExpiresDateMS         string `json:"expires_date_ms"`
	PurchaseDateMS        string `json:"purchase_date_ms"`
	CancellationDate      string `json:"cancellation_date"`
	CancellationDateMS    string `json:"cancellation_date_ms"`
	IsTrial               string `json:"is_trial_period"`
	AppAccountToken       string `json:"app_account_token"`
}

type Receipt struct {
	Status            *int       `json:"status"`
	Environment       string     `json:"environment"`
	RequestDateMS     string     `json:"request_date_ms"`
	LatestReceiptInfo []Purchase `json:"latest_receipt_info"`
	Receipt           struct {
		BundleID      string     `json:"bundle_id"`
		AppItemID     int64      `json:"app_item_id"`
		RequestDateMS string     `json:"request_date_ms"`
		Purchases     []Purchase `json:"in_app"`
	} `json:"receipt"`
	PendingRenewalInfo []struct {
		OriginalTransactionID string `json:"original_transaction_id"`
		AutoRenewStatus       string `json:"auto_renew_status"`
	} `json:"pending_renewal_info"`
}

func (p *Provider) allowSandbox() bool {
	return p.config.AllowSandbox || os.Getenv("APPLE_ALLOW_SANDBOX_RECEIPTS") == "true"
}

func (p *Provider) bundle() string {
	if p.config.BundleID != "" {
		return p.config.BundleID
	}
	return os.Getenv("APPLE_BUNDLE_ID")
}

func (p *Provider) VerifyReceipt(ctx context.Context, data string, sandbox bool) (Receipt, error) {
	secret := p.config.SharedSecret
	if secret == "" {
		secret = os.Getenv("APPLE_SHARED_SECRET")
	}
	if strings.TrimSpace(secret) == "" {
		return Receipt{}, payments.MissingConfiguration("APPLE_SHARED_SECRET", "payments")
	}
	if len(data) == 0 || len(data) > maxReceiptBytes || sandbox && !p.allowSandbox() {
		return Receipt{}, payments.ErrInvalidProof
	}
	body := map[string]any{"receipt-data": data, "password": secret, "exclude-old-transactions": true}
	endpoint := p.production
	if sandbox {
		endpoint = p.sandbox
	}
	verified, err := submission(ctx, endpoint, body)
	if err != nil {
		return Receipt{}, err
	}
	if *verified.Status == 21007 && !sandbox {
		if !p.allowSandbox() {
			return Receipt{}, payments.ErrInvalidProof
		}
		return submission(ctx, p.sandbox, body)
	}
	if strings.EqualFold(verified.Environment, "sandbox") && !p.allowSandbox() {
		return Receipt{}, payments.ErrInvalidProof
	}
	return verified, nil
}

func submission(ctx context.Context, endpoint vendorwire.Endpoint, body map[string]any) (Receipt, error) {
	var result Receipt
	response, err := endpoint.Do(ctx, httpclient.Request{Method: http.MethodPost, Body: body, Header: http.Header{"Accept": {"application/json"}}})
	if err != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return result, &vendorwire.Failure{Status: response.Status, Cause: ErrUpstream}
	}
	if json.Unmarshal(response.Body, &result) != nil || result.Status == nil {
		return Receipt{}, ErrUpstream
	}
	return result, nil
}

func receiptError(status int) error {
	switch status {
	case 0:
		return nil
	case 21004:
		return payments.ErrProviderConfig
	case 21005, 21009:
		return ErrUpstream
	default:
		return payments.ErrInvalidProof
	}
}

func latest(receipt Receipt) (Purchase, *time.Time) {
	items := receipt.LatestReceiptInfo
	if items == nil {
		items = receipt.Receipt.Purchases
	}
	var chosen Purchase
	var cutoff *time.Time
	for _, item := range items {
		date := milliseconds(item.ExpiresDateMS)
		if date != nil && (cutoff == nil || date.After(*cutoff)) {
			chosen, cutoff = item, date
		}
	}
	return chosen, cutoff
}

func milliseconds(value string) *time.Time {
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed <= 0 || parsed >= 253402300800000 {
		return nil
	}
	date := time.UnixMilli(parsed).UTC()
	return &date
}

func (item Purchase) canceled() bool {
	return item.CancellationDate != "" || item.CancellationDateMS != ""
}

func autoRenews(receipt Receipt, item Purchase, now time.Time) bool {
	for _, renewal := range receipt.PendingRenewalInfo {
		if renewal.OriginalTransactionID == item.OriginalTransactionID {
			return renewal.AutoRenewStatus == "1"
		}
	}
	date := milliseconds(item.ExpiresDateMS)
	return date != nil && date.After(now) && !item.canceled()
}

func (p *Provider) VerifyPayment(ctx context.Context, proof payments.Proof) (payments.Verified, error) {
	if proof.ProductID == "" {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	receipt, err := p.VerifyReceipt(ctx, proof.Receipt, false)
	if err != nil {
		return payments.Verified{}, err
	}
	if err = receiptError(*receipt.Status); err != nil {
		return payments.Verified{}, err
	}
	if bundle := p.bundle(); bundle != "" && receipt.Receipt.BundleID != bundle {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	if p.config.AppAppleID != 0 && !strings.EqualFold(receipt.Environment, "sandbox") && receipt.Receipt.AppItemID != p.config.AppAppleID {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	item, expires := latest(receipt)
	now := p.config.Clock()
	if item.OriginalTransactionID == "" || item.ProductID != proof.ProductID || item.canceled() || expires == nil || !expires.After(now) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	renews := autoRenews(receipt, item, now)
	return payments.Verified{TransactionID: item.OriginalTransactionID, ProductID: item.ProductID, BuyerRef: item.AppAccountToken,
		ExpiresAt: expires, AutoRenews: &renews}, nil
}

func (*Provider) VerificationFlow() payments.VerificationFlow { return payments.StoreReceipt }

func DescribeStatus(status int) string {
	messages := map[int]string{
		0: "Apple verified the receipt.", 21000: "Apple could not parse the request.", 21002: "The receipt is malformed or missing.",
		21003: "Apple could not authenticate the receipt.", 21004: "The configured Apple shared secret did not match.",
		21005: "The Apple receipt server is temporarily unavailable.", 21006: "The subscription has expired.",
		21007: "The sandbox receipt reached the production endpoint.", 21008: "The production receipt reached the sandbox endpoint.",
		21009: "Apple could not access the receipt data.", 21010: "Apple could not find the user account.",
	}
	if message, found := messages[status]; found {
		return message
	}
	return fmt.Sprintf("Unrecognized Apple receipt status %d.", status)
}
