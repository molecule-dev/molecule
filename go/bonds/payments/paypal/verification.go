package paypal

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

var (
	_ payments.CheckoutProvider                 = (*Provider)(nil)
	_ payments.Verifier                         = (*Provider)(nil)
	_ payments.CancellationProvider             = (*Provider)(nil)
	_ payments.OwnedCancellationProvider        = (*Provider)(nil)
	_ payments.HostedSubscriptionChangeProvider = (*Provider)(nil)
)

func (*Provider) VerificationFlow() payments.VerificationFlow { return payments.HostedSubscription }

func NormalizeStatus(status string) payments.SubscriptionStatus {
	switch status {
	case "APPROVAL_PENDING", "APPROVED":
		return payments.Pending
	case "ACTIVE":
		return payments.Active
	case "SUSPENDED":
		return payments.PastDue
	case "CANCELLED":
		return payments.Canceled
	case "EXPIRED":
		return payments.Expired
	default:
		return payments.Unknown
	}
}

func parseTime(value string) *time.Time {
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil
	}
	parsed = parsed.UTC()
	return &parsed
}

func unixMillis(value string) *int64 {
	parsed := parseTime(value)
	if parsed == nil {
		return nil
	}
	millis := parsed.UnixMilli()
	return &millis
}

func NormalizeSubscription(row Subscription, plan Plan) payments.Subscription {
	product := plan.ProductID
	if product == "" {
		product = row.PlanID
	}
	start := row.StatusUpdated
	if start == "" {
		start = row.Created
	}
	state := NormalizeStatus(row.Status)
	result := payments.Subscription{
		Provider: "paypal", ID: row.ID, ProductID: product, Status: state, Active: state == payments.Active,
		CurrentPeriodStart: unixMillis(start), CurrentPeriodEnd: unixMillis(row.Billing.NextBilling),
		WillRenew: state == payments.Active,
	}
	if state == payments.Canceled {
		result.CanceledAt = unixMillis(row.StatusUpdated)
	}
	return result
}

func (p *Provider) planOrFallback(ctx context.Context, session remote, id string) (Plan, error) {
	plan, err := p.getPlan(ctx, session, id)
	if notFound(err) {
		return Plan{}, nil
	}
	return plan, err
}

func (p *Provider) Subscription(ctx context.Context, id string) (payments.Subscription, error) {
	session, err := p.connect()
	if err != nil {
		return payments.Subscription{}, err
	}
	row, err := p.getSubscription(ctx, session, id)
	if err != nil {
		return payments.Subscription{}, err
	}
	plan, err := p.planOrFallback(ctx, session, row.PlanID)
	if err != nil {
		return payments.Subscription{}, err
	}
	return NormalizeSubscription(row, plan), nil
}

// ChangeHostedSubscription asks PayPal to revise an existing buyer-owned
// subscription. Approval links never change local entitlements.
func (p *Provider) ChangeHostedSubscription(ctx context.Context, input payments.HostedSubscriptionChange) (payments.HostedSubscriptionResult, error) {
	var result payments.HostedSubscriptionResult
	if input.BuyerID == "" || !validID(input.CustomerID, "") || !validID(input.PriceID, "P-") {
		return result, payments.ErrInvalidProof
	}
	if !validID(input.SubscriptionID, "I-") {
		// An order's capture ID is not a recurring subscription.
		if validID(input.SubscriptionID, "") && !strings.HasPrefix(input.SubscriptionID, "I-") {
			return result, payments.ErrSubscriptionEnded
		}
		return result, payments.ErrInvalidProof
	}
	session, err := p.connect()
	if err != nil {
		return result, err
	}
	owner := payments.SubscriptionOwner{SubscriptionID: input.SubscriptionID, CustomerID: input.CustomerID, BuyerID: input.BuyerID}
	row, err := p.getOwnedSubscription(ctx, session, owner)
	if err != nil {
		return result, err
	}
	state := NormalizeStatus(row.Status)
	if state == payments.Canceled || state == payments.Expired {
		return result, payments.ErrSubscriptionEnded
	}
	if state != payments.Active && (state != payments.PastDue || row.PlanID == input.PriceID) {
		return result, payments.ErrInvalidProof
	}
	if row.PlanID != input.PriceID {
		revised, err := p.reviseSubscription(ctx, session, row.ID, input.PriceID, input.IdempotencyKey)
		if err != nil || revised.URL != "" {
			return payments.HostedSubscriptionResult{CheckoutURL: revised.URL}, err
		}
		row, err = p.getOwnedSubscription(ctx, session, owner)
		if errors.Is(err, payments.ErrSubscriptionEnded) {
			return result, payments.ErrInvalidProof
		}
		if err != nil {
			return result, err
		}
		if row.PlanID != input.PriceID || NormalizeStatus(row.Status) != payments.Active {
			return result, payments.ErrInvalidProof
		}
	}
	if end := parseTime(row.Billing.NextBilling); end == nil || !end.After(p.config.Now()) {
		return result, payments.ErrInvalidProof
	}
	plan, err := p.planOrFallback(ctx, session, row.PlanID)
	if err != nil {
		return result, err
	}
	result.Subscription = NormalizeSubscription(row, plan)
	return result, nil
}

func (p *Provider) getOwnedSubscription(ctx context.Context, session remote, owner payments.SubscriptionOwner) (Subscription, error) {
	row, err := p.getSubscription(ctx, session, owner.SubscriptionID)
	if err != nil {
		if notFound(err) {
			return Subscription{}, payments.ErrSubscriptionEnded
		}
		return Subscription{}, err
	}
	if row.Buyer != owner.BuyerID || row.Subscriber.PayerID != owner.CustomerID {
		return Subscription{}, payments.ErrInvalidProof
	}
	return row, nil
}

// CancelOwnedSubscription verifies the buyer binding before immediate PayPal cancellation.
func (p *Provider) CancelOwnedSubscription(ctx context.Context, owner payments.SubscriptionOwner) (payments.Subscription, error) {
	if !validID(owner.SubscriptionID, "I-") || !validID(owner.CustomerID, "") || owner.BuyerID == "" {
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	session, err := p.connect()
	if err != nil {
		return payments.Subscription{}, err
	}
	row, err := p.getOwnedSubscription(ctx, session, owner)
	if err != nil {
		return payments.Subscription{}, err
	}
	if state := NormalizeStatus(row.Status); state == payments.Canceled || state == payments.Expired {
		return payments.Subscription{}, payments.ErrSubscriptionEnded
	}
	return p.cancelSubscription(ctx, session, row, "")
}

func (p *Provider) CancelSubscription(ctx context.Context, id string) (payments.Subscription, error) {
	return p.CancelSubscriptionWithReason(ctx, id, "")
}

// CancelSubscriptionWithReason cancels a PayPal subscription immediately with an optional reason.
func (p *Provider) CancelSubscriptionWithReason(ctx context.Context, id, reason string) (payments.Subscription, error) {
	session, err := p.connect()
	if err != nil {
		return payments.Subscription{}, err
	}
	row, err := p.getSubscription(ctx, session, id)
	if err != nil {
		return payments.Subscription{}, err
	}
	return p.cancelSubscription(ctx, session, row, reason)
}

func (p *Provider) cancelSubscription(ctx context.Context, session remote, row Subscription, reason string) (payments.Subscription, error) {
	plan, err := p.planOrFallback(ctx, session, row.PlanID)
	if err != nil {
		return payments.Subscription{}, err
	}
	state := NormalizeStatus(row.Status)
	if state == payments.Canceled || state == payments.Expired {
		return NormalizeSubscription(row, plan), nil
	}
	if strings.TrimSpace(reason) == "" {
		reason = "Canceled by the subscriber"
	}
	_, err = call[struct{}](ctx, p, session, http.MethodPost, subscriptionsPath+"/"+row.ID+"/cancel", "",
		map[string]string{"reason": reason})
	if err != nil {
		return payments.Subscription{}, err
	}
	row.Status = "CANCELLED"
	row.StatusUpdated = p.config.Now().UTC().Format(time.RFC3339Nano)
	return NormalizeSubscription(row, plan), nil
}

func (p *Provider) VerifyPayment(ctx context.Context, proof payments.Proof) (payments.Verified, error) {
	if !validID(proof.Reference, "") || proof.BuyerRef == "" {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	session, err := p.connect()
	if err != nil {
		return payments.Verified{}, err
	}
	if strings.HasPrefix(proof.Reference, "I-") {
		return p.verifySubscription(ctx, session, proof)
	}
	return p.verifyOrder(ctx, session, proof)
}

func (p *Provider) verifySubscription(ctx context.Context, session remote, proof payments.Proof) (payments.Verified, error) {
	row, err := p.getSubscription(ctx, session, proof.Reference)
	if err != nil {
		return payments.Verified{}, proofError(err)
	}
	if row.Buyer != proof.BuyerRef || row.Status != "ACTIVE" || !validID(row.Subscriber.PayerID, "") {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	end := parseTime(row.Billing.NextBilling)
	if end == nil || !end.After(p.config.Now()) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	plan, err := p.planOrFallback(ctx, session, row.PlanID)
	if err != nil {
		return payments.Verified{}, err
	}
	normalized := NormalizeSubscription(row, plan)
	if proof.ProductID != "" && proof.ProductID != normalized.ProductID && proof.ProductID != row.PlanID {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	data := map[string]any{
		"customerId":         row.Subscriber.PayerID,
		"planId":             row.PlanID,
		"subscriptionId":     row.ID,
		"viaCheckoutSession": true,
	}
	if row.Buyer != "" {
		data["userId"] = row.Buyer
	}
	return payments.Verified{
		ProductID: normalized.ProductID, PriceID: row.PlanID, TransactionID: row.ID,
		CustomerID: row.Subscriber.PayerID, BuyerRef: row.Buyer, ViaCheckout: true,
		ExpiresAt: end, AutoRenews: &normalized.WillRenew, Data: data,
	}, nil
}

func validPurchase(order Order, proof payments.Proof) bool {
	if len(order.Units) != 1 || !validID(order.Payer.PayerID, "") || order.Intent != "" && order.Intent != "CAPTURE" {
		return false
	}
	unit := order.Units[0]
	return unit.Buyer == proof.BuyerRef && unit.ProductID != "" &&
		(proof.ProductID == "" || unit.ProductID == proof.ProductID)
}

func (p *Provider) verifyOrder(ctx context.Context, session remote, proof payments.Proof) (payments.Verified, error) {
	row, err := p.order(ctx, session, proof.Reference, false)
	if err != nil {
		return payments.Verified{}, proofError(err)
	}
	if !validPurchase(row, proof) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	if row.Status == "APPROVED" {
		before := row
		row, err = p.order(ctx, session, proof.Reference, true)
		if err != nil {
			return payments.Verified{}, proofError(err)
		}
		if !validPurchase(row, proof) || row.Payer.PayerID != before.Payer.PayerID || row.Units[0].ProductID != before.Units[0].ProductID {
			return payments.Verified{}, payments.ErrInvalidProof
		}
	}
	captures := row.Units[0].Payments.Captures
	if row.Status != "COMPLETED" || len(captures) != 1 || !validID(captures[0].ID, "") || captures[0].Status != "COMPLETED" ||
		!sameAmount(row.Units[0].Amount, captures[0].Amount) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	renews := false
	data := map[string]any{
		"customerId":         row.Payer.PayerID,
		"orderId":            row.ID,
		"viaCheckoutSession": true,
	}
	if row.Units[0].Buyer != "" {
		data["userId"] = row.Units[0].Buyer
	}
	return payments.Verified{
		ProductID: row.Units[0].ProductID, TransactionID: captures[0].ID, CustomerID: row.Payer.PayerID,
		BuyerRef: row.Units[0].Buyer, ViaCheckout: true, AutoRenews: &renews, Data: data,
	}, nil
}

func sameAmount(requested, captured Amount) bool {
	if requested.Currency != captured.Currency || !currencyCode.MatchString(requested.Currency) {
		return false
	}
	normalize := func(value string) string {
		if !decimalAmount.MatchString(value) || strings.Trim(value, "0.") == "" {
			return ""
		}
		units, fraction, _ := strings.Cut(value, ".")
		units = strings.TrimLeft(units, "0")
		return units + "." + strings.TrimRight(fraction, "0")
	}
	expected := normalize(requested.Value)
	return expected != "" && expected == normalize(captured.Value)
}

func proofError(err error) error {
	if notFound(err) {
		return payments.ErrInvalidProof
	}
	return err
}
