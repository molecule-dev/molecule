package google

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

var recurringOrder = regexp.MustCompile(`^(GPA\.[0-9]+-[0-9]+-[0-9]+-[0-9]+)\.\.[0-9]+$`)

var _ payments.Verifier = (*Provider)(nil)
var _ payments.ReceiptAcknowledger = (*Provider)(nil)

type LineItem struct {
	ProductID               string `json:"productId"`
	LatestSuccessfulOrderID string `json:"latestSuccessfulOrderId"`
	ExpiryTime              string `json:"expiryTime"`
	AutoRenewingPlan        *struct {
		Enabled bool `json:"autoRenewEnabled"`
	} `json:"autoRenewingPlan"`
}

type SubscriptionPurchase struct {
	State                string     `json:"subscriptionState"`
	StartTime            string     `json:"startTime"`
	AcknowledgementState string     `json:"acknowledgementState"`
	LatestOrderID        string     `json:"latestOrderId"`
	LineItems            []LineItem `json:"lineItems"`
	TestPurchase         *struct{}  `json:"testPurchase"`
	ExternalAccounts     struct {
		Buyer string `json:"obfuscatedExternalAccountId"`
	} `json:"externalAccountIdentifiers"`
	Cancellation struct {
		UserInitiated struct {
			Time string `json:"cancelTime"`
		} `json:"userInitiatedCancellation"`
	} `json:"canceledStateContext"`
}

type ProductPurchase struct {
	OrderID              string `json:"orderId"`
	PurchaseState        *int   `json:"purchaseState"`
	AcknowledgementState *int   `json:"acknowledgementState"`
	ConsumptionState     *int   `json:"consumptionState,omitempty"`
	PurchaseTimeMillis   string `json:"purchaseTimeMillis,omitempty"`
	PurchaseType         *int   `json:"purchaseType"`
	Buyer                string `json:"obfuscatedExternalAccountId"`
}

func tokenHash(purchaseToken string) string {
	digest := sha256.Sum256([]byte(purchaseToken))
	return hex.EncodeToString(digest[:])
}

func (*Provider) VerificationFlow() payments.VerificationFlow { return payments.StoreReceipt }

func cleanSegment(value string) (string, bool) {
	if value == "" || len(value) > 4096 || value == "." || value == ".." || strings.ContainsAny(value, "\x00\r\n\\/") {
		return "", false
	}
	return strings.ReplaceAll(url.QueryEscape(value), "+", "%20"), true
}

func (p *Provider) VerifySubscription(ctx context.Context, purchaseToken string) (SubscriptionPurchase, error) {
	var result SubscriptionPurchase
	app, err := p.application()
	if err != nil {
		return result, err
	}
	token, ok := cleanSegment(purchaseToken)
	if !ok {
		return result, payments.ErrInvalidProof
	}
	data, err := p.request(ctx, http.MethodGet, "/applications/"+app+"/purchases/subscriptionsv2/tokens/"+token, nil, nil)
	if err == nil && (json.Unmarshal(data, &result) != nil || result.State == "") {
		err = ErrUpstream
	}
	return result, err
}

func (p *Provider) productPath(kind, productID, purchaseToken string) (string, error) {
	app, err := p.application()
	if err != nil {
		return "", err
	}
	product, productValid := cleanSegment(productID)
	token, tokenValid := cleanSegment(purchaseToken)
	if !productValid || !tokenValid {
		return "", payments.ErrInvalidProof
	}
	return "/applications/" + app + "/purchases/" + kind + "/" + product + "/tokens/" + token, nil
}

func (p *Provider) VerifyProduct(ctx context.Context, productID, purchaseToken string) (ProductPurchase, error) {
	var result ProductPurchase
	path, err := p.productPath("products", productID, purchaseToken)
	if err != nil {
		return result, err
	}
	data, err := p.request(ctx, http.MethodGet, path, nil, nil)
	if err == nil && (json.Unmarshal(data, &result) != nil || result.PurchaseState == nil) {
		err = ErrUpstream
	}
	return result, err
}

// AcknowledgeSubscription is called after an entitlement has been durably stored.
func (p *Provider) AcknowledgeSubscription(ctx context.Context, productID, purchaseToken string) error {
	return p.acknowledge(ctx, "subscriptions", productID, purchaseToken)
}

func (p *Provider) AcknowledgeProduct(ctx context.Context, productID, purchaseToken string) error {
	return p.acknowledge(ctx, "products", productID, purchaseToken)
}

func (p *Provider) acknowledge(ctx context.Context, kind, productID, purchaseToken string) error {
	path, err := p.productPath(kind, productID, purchaseToken)
	if err != nil {
		return err
	}
	_, err = p.request(ctx, http.MethodPost, path+":acknowledge", nil, struct{}{})
	return err
}

func state(value string) payments.SubscriptionStatus {
	switch value {
	case "SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD":
		return payments.Active
	case "SUBSCRIPTION_STATE_CANCELED":
		return payments.Canceled
	case "SUBSCRIPTION_STATE_EXPIRED", "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED", "SUBSCRIPTION_STATE_REVOKED":
		return payments.Expired
	case "SUBSCRIPTION_STATE_PENDING":
		return payments.Pending
	case "SUBSCRIPTION_STATE_PAUSED":
		return payments.Paused
	case "SUBSCRIPTION_STATE_ON_HOLD":
		return payments.PastDue
	default:
		return payments.Unknown
	}
}

func timestamp(value string) *time.Time {
	date, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil
	}
	utc := date.UTC()
	return &utc
}

func epoch(date *time.Time) *int64 {
	if date == nil {
		return nil
	}
	value := date.UnixMilli()
	return &value
}

func (item LineItem) renews() *bool {
	if item.AutoRenewingPlan == nil {
		return nil
	}
	return &item.AutoRenewingPlan.Enabled
}

// orderFamily keeps renewal events bound to the initial ledger purchase.
func orderFamily(order string) string {
	if match := recurringOrder.FindStringSubmatch(order); len(match) == 2 {
		return match[1]
	}
	return order
}

func (purchase SubscriptionPurchase) line(productID string) (LineItem, *time.Time) {
	var selected LineItem
	var cutoff *time.Time
	for _, item := range purchase.LineItems {
		if item.LatestSuccessfulOrderID == "" && len(purchase.LineItems) == 1 {
			item.LatestSuccessfulOrderID = purchase.LatestOrderID
		}
		if item.ProductID == productID && item.LatestSuccessfulOrderID != "" {
			if expires := timestamp(item.ExpiryTime); expires != nil && (cutoff == nil || expires.After(*cutoff)) {
				selected, cutoff = item, expires
			}
		}
	}
	return selected, cutoff
}

func (p *Provider) VerifyPayment(ctx context.Context, proof payments.Proof) (payments.Verified, error) {
	if proof.ProductID == "" {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	purchase, err := p.VerifySubscription(ctx, proof.Receipt)
	if err != nil {
		return payments.Verified{}, err
	}
	status := state(purchase.State)
	item, expires := purchase.line(proof.ProductID)
	if purchase.TestPurchase != nil && !p.config.AllowTestPurchases || status != payments.Active && status != payments.Canceled ||
		expires == nil || !expires.After(p.config.Clock()) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	customerID := tokenHash(proof.Receipt)
	autoRenews := item.AutoRenewingPlan != nil && item.AutoRenewingPlan.Enabled
	return payments.Verified{
		ProductID:     item.ProductID,
		TransactionID: orderFamily(item.LatestSuccessfulOrderID),
		CustomerID:    customerID,
		BuyerRef:      purchase.ExternalAccounts.Buyer,
		ExpiresAt:     expires,
		AutoRenews:    &autoRenews,
		Data: map[string]any{
			"customerId":        customerID,
			"subscriptionState": purchase.State,
		},
	}, nil
}

// AcknowledgeReceipt checks the latest acknowledgement state before writing to Play.
func (p *Provider) AcknowledgeReceipt(ctx context.Context, proof payments.Proof) error {
	purchase, err := p.VerifySubscription(ctx, proof.Receipt)
	if err != nil {
		return err
	}
	item, expires := purchase.line(proof.ProductID)
	status := state(purchase.State)
	if item.ProductID == "" || proof.ProductID == "" || expires == nil || !expires.After(p.config.Clock()) ||
		purchase.TestPurchase != nil && !p.config.AllowTestPurchases || status != payments.Active && status != payments.Canceled {
		return payments.ErrInvalidProof
	}
	if purchase.AcknowledgementState == "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" {
		return nil
	}
	return p.AcknowledgeSubscription(ctx, item.ProductID, proof.Receipt)
}

func NormalizeSubscription(purchase SubscriptionPurchase, productID string) payments.Subscription {
	var item LineItem
	if index := slices.IndexFunc(purchase.LineItems, func(item LineItem) bool { return item.ProductID == productID }); index >= 0 {
		item = purchase.LineItems[index]
	}
	status := state(purchase.State)
	if purchase.State == "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED" || purchase.State == "SUBSCRIPTION_STATE_REVOKED" {
		status = payments.Unknown
	}
	renews := item.renews()
	return payments.Subscription{Provider: "google", ID: item.LatestSuccessfulOrderID, ProductID: productID, Status: status,
		Active: IsSubscriptionActive(&purchase), CurrentPeriodStart: epoch(timestamp(purchase.StartTime)), CurrentPeriodEnd: epoch(timestamp(item.ExpiryTime)),
		CanceledAt: epoch(timestamp(purchase.Cancellation.UserInitiated.Time)), WillRenew: renews != nil && *renews}
}

func IsSubscriptionActive(purchase *SubscriptionPurchase) bool {
	return purchase != nil && state(purchase.State) == payments.Active
}
