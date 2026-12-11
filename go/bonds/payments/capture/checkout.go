package capture

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

const (
	DefaultWebhookSecret    = "whsec_capture_dev_secret"
	DefaultWebhookTolerance = 5 * time.Minute
	SignatureHeader         = "Stripe-Signature"
	SessionPlaceholder      = "{CHECKOUT_SESSION_ID}"
)

type CaptureError struct {
	Status int
	Key    string
}

func (e *CaptureError) Error() string    { return e.Key }
func (e *CaptureError) ErrorKey() string { return e.Key }
func (e *CaptureError) StatusCode() int  { return e.Status }

// IsCaptureError reports an error produced by the capture provider, optionally matching a key.
func IsCaptureError(err error, key string) bool {
	var capture *CaptureError
	return errors.As(err, &capture) && capture != nil && (key == "" || capture.Key == key)
}

var (
	ErrNotFound     = &CaptureError{Status: http.StatusNotFound, Key: "payments.capture.notFound"}
	ErrInvalidState = &CaptureError{Status: http.StatusConflict, Key: "payments.capture.invalidState"}
	ErrUnsupported  = &CaptureError{Status: http.StatusNotImplemented, Key: "payments.capture.unsupported"}
)

type Config struct {
	Name             string
	Ledger           *Ledger
	Redirects        payments.Redirects
	Catalog          map[string]Price
	StrictCatalog    bool
	ManualCheckout   bool
	Production       bool
	WebhookSecret    string `json:"-"`
	WebhookTolerance time.Duration
	Now              func() time.Time `json:"-"`
}

func (Config) String() string     { return "simulated payments configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	config Config
	ledger *Ledger
	secret string
}

var (
	_ payments.SubscriptionProvider       = (*Provider)(nil)
	_ payments.SubscriptionChangeProvider = (*Provider)(nil)
	_ payments.PeriodCancellationProvider = (*Provider)(nil)
	_ payments.Verifier                   = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	if config.Production || strings.EqualFold(os.Getenv("NODE_ENV"), "production") {
		return nil, payments.ErrProviderConfig
	}
	if config.Name == "" {
		config.Name = "stripe"
	}
	if config.Ledger == nil {
		config.Ledger = new(Ledger)
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.Redirects.Origin() == "" {
		var err error
		config.Redirects, err = payments.NewRedirects(payments.RedirectConfig{LocalDevelopment: true})
		if err != nil {
			return nil, err
		}
	}
	if config.WebhookTolerance < 0 {
		return nil, payments.ErrProviderConfig
	}
	if config.WebhookTolerance == 0 {
		config.WebhookTolerance = DefaultWebhookTolerance
	}
	if config.WebhookSecret == "" {
		config.WebhookSecret = os.Getenv("PAYMENTS_CAPTURE_WEBHOOK_SECRET")
	}
	if config.WebhookSecret == "" {
		config.WebhookSecret = DefaultWebhookSecret
	}
	catalog := make(map[string]Price, len(config.Catalog))
	for id, price := range config.Catalog {
		if id == "" || price.UnitAmount != nil && *price.UnitAmount < 0 {
			return nil, payments.ErrProviderConfig
		}
		if price.ProductID == "" {
			price.ProductID = id
		}
		switch price.Interval {
		case "", "day", "week", "month", "year":
		default:
			return nil, payments.ErrProviderConfig
		}
		price.UnitAmount = cloneAmount(price.UnitAmount)
		catalog[id] = price
	}
	config.Catalog = catalog
	secret := config.WebhookSecret
	config.WebhookSecret = ""
	return &Provider{config: config, ledger: config.Ledger, secret: secret}, nil
}

func (p *Provider) Name() string                              { return p.config.Name }
func (*Provider) IsCapture() bool                             { return true }
func (*Provider) String() string                              { return "simulated payments provider" }
func (p *Provider) GoString() string                          { return p.String() }
func (p *Provider) Snapshot() Snapshot                        { return p.ledger.Snapshot() }
func (p *Provider) Clear()                                    { p.ledger.Clear() }
func (*Provider) VerificationFlow() payments.VerificationFlow { return payments.HostedSubscription }

func (p *Provider) now() time.Time { return p.config.Now().UTC() }

func (p *Provider) log(method, ref, outcome string) {
	p.ledger.records.Operations = append(p.ledger.records.Operations, Operation{
		Method: method, Reference: ref, Outcome: outcome, At: p.now(),
	})
}

func (p *Provider) price(id string) (Price, bool) {
	if price, exists := p.config.Catalog[id]; exists {
		return price, true
	}
	return Price{ProductID: id}, id != "" && !p.config.StrictCatalog
}

func intervalEnd(start time.Time, interval string) time.Time {
	switch interval {
	case "day":
		return start.AddDate(0, 0, 1)
	case "week":
		return start.AddDate(0, 0, 7)
	case "year":
		return start.AddDate(1, 0, 0)
	default:
		return start.AddDate(0, 1, 0)
	}
}

func sameOrigin(raw, origin string) bool {
	target, err := url.Parse(raw)
	base, baseErr := url.Parse(origin)
	return err == nil && baseErr == nil && target.Scheme == base.Scheme && strings.EqualFold(target.Host, base.Host) &&
		target.User == nil && target.Opaque == "" && target.Fragment == "" && !strings.ContainsAny(target.Path, "\\\r\n\t")
}

func (p *Provider) operation(method, key string, args any) (string, string, error) {
	if key == "" {
		return "", "", nil
	}
	body, err := json.Marshal(args)
	if err != nil {
		return "", "", err
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(body))
	req := p.ledger.retries[method+"\x00"+key]
	if req.id != "" && req.fingerprint != digest {
		return "", "", ErrInvalidState
	}
	return req.id, digest, nil
}

func (p *Provider) remember(method, key, id, fingerprint string) {
	if key == "" {
		return
	}
	if p.ledger.retries == nil {
		p.ledger.retries = make(map[string]retry)
	}
	p.ledger.retries[method+"\x00"+key] = retry{id: id, fingerprint: fingerprint}
}

func (p *Provider) customer(id string) *Customer {
	return find(p.ledger.records.Customers, id, func(item Customer) string { return item.ID })
}

func (p *Provider) addCustomer(user string) string {
	id := p.ledger.next("cus")
	p.ledger.records.Customers = append(p.ledger.records.Customers, Customer{ID: id, UserID: user, CreatedAt: p.now()})
	return id
}

func (p *Provider) session(id string) *CheckoutSession {
	return find(p.ledger.records.Checkouts, id, func(item CheckoutSession) string { return item.ID })
}

func (p *Provider) subscription(id string) *Subscription {
	current := find(p.ledger.records.Subscriptions, id, func(item Subscription) string { return item.ID })
	if current != nil && current.CancelAtPeriodEnd && current.Status != payments.Canceled && !p.now().Before(current.PeriodEnd) {
		current.Status, current.CanceledAt = payments.Canceled, current.PeriodEnd
	}
	return current
}

func (p *Provider) CreateCheckout(ctx context.Context, req payments.Checkout) (payments.HostedSession, error) {
	if err := ctx.Err(); err != nil {
		return payments.HostedSession{}, err
	}
	price, ok := p.price(req.PriceID)
	if !ok || req.ReferenceID == "" || req.Quantity < 0 || req.Quantity > 10000 {
		return payments.HostedSession{}, payments.ErrInvalidProof
	}
	req.Quantity = max(1, req.Quantity)
	redirects, err := p.config.Redirects.Checkout(p.Name(), SessionPlaceholder)
	if err != nil {
		return payments.HostedSession{}, err
	}
	if req.SuccessURL == "" {
		req.SuccessURL = redirects.SuccessURL
	}
	if req.CancelURL == "" {
		req.CancelURL = redirects.CancelURL
	}
	if !sameOrigin(req.SuccessURL, redirects.AppOrigin) || !sameOrigin(req.CancelURL, redirects.AppOrigin) {
		return payments.HostedSession{}, payments.ErrInvalidProof
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	return p.checkout(req, price)
}

// checkout creates a session while the caller holds the ledger lock.
func (p *Provider) checkout(req payments.Checkout, price Price) (payments.HostedSession, error) {
	prior, hash, err := p.operation("checkout", req.IdempotencyKey, req)
	if err != nil {
		return payments.HostedSession{}, err
	}
	if prior != "" {
		return p.session(prior).HostedSession, nil
	}
	pending := CheckoutSession{
		CustomerID: req.CustomerID, UserID: req.ReferenceID, PriceID: req.PriceID, ProductID: price.ProductID,
		CancelURL: req.CancelURL, Status: "open", Quantity: req.Quantity, CreatedAt: p.now(),
	}
	if pending.CustomerID != "" {
		customer := p.customer(pending.CustomerID)
		if customer == nil || customer.UserID != "" && customer.UserID != pending.UserID {
			return payments.HostedSession{}, payments.ErrInvalidProof
		}
	} else {
		if customer := p.customerForUser(pending.UserID); customer != nil {
			pending.CustomerID = customer.ID
		} else {
			pending.CustomerID = p.addCustomer(pending.UserID)
		}
	}
	pending.ID = p.ledger.next("cs")
	pending.URL = strings.ReplaceAll(req.SuccessURL, SessionPlaceholder, pending.ID)
	p.ledger.records.Checkouts = append(p.ledger.records.Checkouts, pending)
	if !p.config.ManualCheckout {
		p.complete(&p.ledger.records.Checkouts[len(p.ledger.records.Checkouts)-1], true)
	}
	p.remember("checkout", req.IdempotencyKey, pending.ID, hash)
	p.log("createCheckout", pending.ID, "ok")
	return pending.HostedSession, nil
}

func (p *Provider) complete(session *CheckoutSession, paid bool) {
	if !paid {
		session.Status = "expired"
		return
	}
	price, _ := p.price(session.PriceID)
	start := p.now().Truncate(time.Second)
	record := Subscription{
		ID: p.ledger.next("sub"), ItemID: p.ledger.next("si"), CustomerID: session.CustomerID, UserID: session.UserID,
		PriceID: session.PriceID, ProductID: session.ProductID, Quantity: session.Quantity, Status: payments.Active,
		PeriodStart: start, PeriodEnd: intervalEnd(start, price.Interval), CreatedAt: p.now(),
	}
	p.ledger.records.Subscriptions = append(p.ledger.records.Subscriptions, record)
	session.Status, session.SubscriptionID = "complete", record.ID
}

func (p *Provider) CompleteCheckout(id string, paid bool) (CheckoutSession, error) {
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	session := p.session(id)
	if session == nil {
		return CheckoutSession{}, ErrNotFound
	}
	if session.Status != "open" {
		return CheckoutSession{}, ErrInvalidState
	}
	p.complete(session, paid)
	p.log("completeCheckout", id, "ok")
	return *session, nil
}

func (p *Provider) VerifyPayment(ctx context.Context, proof payments.Proof) (payments.Verified, error) {
	if err := ctx.Err(); err != nil {
		return payments.Verified{}, err
	}
	if proof.Receipt != "" {
		return p.VerifyReceipt(ctx, proof.Receipt, proof.ProductID)
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	outcome := "null"
	defer func() { p.log("verifySubscription", proof.Reference, outcome) }()
	actual, owner := proof.Reference, ""
	if strings.HasPrefix(proof.Reference, "cs_") {
		session := p.session(proof.Reference)
		if session == nil || session.Status != "complete" {
			return payments.Verified{}, payments.ErrInvalidProof
		}
		actual, owner = session.SubscriptionID, session.UserID
	}
	sub := p.subscription(actual)
	if sub == nil || !payments.IsActiveStatus(sub.Status) || !p.now().Before(sub.PeriodEnd) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	if proof.BuyerRef != "" {
		buyer := owner
		if customer := p.customer(sub.CustomerID); buyer == "" && customer != nil {
			buyer = customer.UserID
		}
		if buyer != "" && buyer != proof.BuyerRef {
			return payments.Verified{}, payments.ErrInvalidProof
		}
	}
	end, auto := sub.PeriodEnd, !sub.CancelAtPeriodEnd
	outcome = "ok"
	viaCheckout := owner != ""
	return payments.Verified{
		ProductID: sub.ProductID, PriceID: sub.PriceID, TransactionID: sub.ID, CustomerID: sub.CustomerID,
		BuyerRef: owner, ViaCheckout: viaCheckout, ExpiresAt: &end, AutoRenews: &auto,
		Data: map[string]any{"customerId": sub.CustomerID, "subscriptionId": sub.ID, "viaCheckoutSession": viaCheckout},
	}, nil
}

// VerifyReceipt refuses native App Store receipts. Hosted checkout grants use VerifyPayment.
func (p *Provider) VerifyReceipt(ctx context.Context, _ string, productID string) (payments.Verified, error) {
	return payments.Verified{}, p.refuseStoreOperation(ctx, "verifyReceipt", productID)
}

// VerifyPurchase refuses native Google Play purchase tokens.
func (p *Provider) VerifyPurchase(ctx context.Context, _ string, productID string) (payments.Verified, error) {
	return payments.Verified{}, p.refuseStoreOperation(ctx, "verifyPurchase", productID)
}

// ParseNotification refuses native store notifications. Simulated events are signed webhooks.
func (p *Provider) ParseNotification(ctx context.Context, _ any) (payments.Notification, error) {
	return payments.Notification{}, p.refuseStoreOperation(ctx, "parseNotification", "")
}

func (p *Provider) refuseStoreOperation(ctx context.Context, method, reference string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.ledger.mu.Lock()
	p.log(method, reference, "refused")
	p.ledger.mu.Unlock()
	return fmt.Errorf("%s is unsupported for hosted checkout: %w", method, ErrUnsupported)
}

func (p *Provider) Portal(ctx context.Context, customerID, destination string) (payments.HostedSession, error) {
	if err := ctx.Err(); err != nil {
		return payments.HostedSession{}, err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	customer := p.customer(customerID)
	if customer == nil {
		return payments.HostedSession{}, ErrNotFound
	}
	result, err := p.portal(customer, destination)
	if err == nil {
		p.log("createPortal", result.ID, "ok")
	}
	return result, err
}

// portal creates a billing portal receipt while the caller holds the ledger lock.
func (p *Provider) portal(customer *Customer, destination string) (payments.HostedSession, error) {
	if !sameOrigin(destination, p.config.Redirects.Origin()) {
		var err error
		destination, err = p.config.Redirects.BillingPortal(destination)
		if err != nil {
			return payments.HostedSession{}, err
		}
	}
	if destination == "" {
		return payments.HostedSession{}, errors.New("payments capture: no portal destination")
	}
	ref := payments.HostedSession{ID: p.ledger.next("bps"), URL: destination}
	p.ledger.records.PortalSessions = append(p.ledger.records.PortalSessions, PortalSession{
		HostedSession: ref, CustomerID: customer.ID, UserID: customer.UserID, CreatedAt: p.now(),
	})
	return ref, nil
}
