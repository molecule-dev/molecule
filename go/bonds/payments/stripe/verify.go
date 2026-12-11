package stripe

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
)

func (*Provider) VerificationFlow() payments.VerificationFlow { return payments.HostedSubscription }

// VerifyPayment resolves a checkout or subscription from Stripe's API. The
// returned buyer reference is populated only from the completed checkout.
func (p *Provider) VerifyPayment(ctx context.Context, proof payments.Proof) (payments.Verified, error) {
	subscription := proof.Reference
	var checkout object
	if id(proof.Reference, "cs_") {
		var err error
		checkout, err = p.send(ctx, http.MethodGet, "/v1/checkout/sessions/"+proof.Reference, "", nil)
		if err != nil {
			return payments.Verified{}, verificationError(err)
		}
		if checkout.ID != proof.Reference || checkout.Status != "complete" || checkout.Mode != "subscription" ||
			checkout.PaymentStatus != "paid" && checkout.PaymentStatus != "no_payment_required" || checkout.ClientReference == "" {
			return payments.Verified{}, payments.ErrInvalidProof
		}
		subscription = expandedID(checkout.Subscription)
	}
	if !id(subscription, "sub_") {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	row, err := p.send(ctx, http.MethodGet, "/v1/subscriptions/"+subscription, "", nil)
	if err != nil {
		return payments.Verified{}, verificationError(err)
	}
	verified, err := verifiedSubscription(row)
	if err != nil || row.ID != subscription || checkout.ID != "" && (checkout.Customer != row.Customer || checkout.LiveMode != row.LiveMode) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	if p.clock != nil && (verified.ExpiresAt == nil || !verified.ExpiresAt.After(p.clock())) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	verified.ViaCheckout, verified.BuyerRef = checkout.ID != "", checkout.ClientReference
	verified.Data = map[string]any{
		"customerId":         row.Customer,
		"subscriptionId":     row.ID,
		"viaCheckoutSession": verified.ViaCheckout,
	}
	return verified, nil
}

func verifiedSubscription(row object) (payments.Verified, error) {
	normalized := normalize(row)
	if !normalized.Active || !id(row.ID, "sub_") || !id(row.Customer, "cus_") || len(row.Items.Data) != 1 {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	price := row.Items.Data[0].Price.ID
	if normalized.ProductID == "" || !id(price, "price_") || normalized.CurrentPeriodEnd == nil {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	expires, renews := time.UnixMilli(*normalized.CurrentPeriodEnd).UTC(), normalized.WillRenew
	return payments.Verified{ProductID: normalized.ProductID, PriceID: price, TransactionID: row.ID, CustomerID: row.Customer,
		ExpiresAt: &expires, AutoRenews: &renews}, nil
}

func verificationError(err error) error {
	var status *httpclient.Error
	if errors.As(err, &status) && status.Status == http.StatusNotFound {
		return payments.ErrInvalidProof
	}
	return err
}
