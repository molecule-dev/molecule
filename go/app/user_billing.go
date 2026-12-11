package app

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/payment"
)

var billingProviderName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
var errBillingOwnership = errors.New("app: subscription belongs to a different account")

const planRequiredKey = "user.error.planKeyRequired"

// userBilling adds the optional plan routes to the existing owner-authenticated users resource.
type userBilling struct {
	catalog   *payment.Catalog
	ledger    *billingLedger
	store     database.TransactionalDataStore
	registry  *bond.Registry
	redirects payments.Redirects
}

func newUserBilling(cfg Config, registry *bond.Registry, store database.TransactionalDataStore) (*userBilling, error) {
	if store == nil {
		return nil, errors.New("app: billing requires a transactional database data store")
	}
	plans, err := payment.NewCatalog(cfg.BillingPlans...)
	if err != nil {
		return nil, err
	}
	records, err := payment.NewLedger(store, cfg.Database, cfg.Clock)
	if err != nil {
		return nil, err
	}
	ledger := &billingLedger{Ledger: records}
	if err := bond.Register[payments.PlanService](registry, payments.PlanCategory, plans); err != nil {
		return nil, err
	}
	if err := bond.Register[payments.RecordService](registry, payments.RecordCategory, ledger); err != nil {
		return nil, err
	}
	for name, provider := range cfg.BillingProviders {
		if !billingProviderName.MatchString(name) {
			return nil, errors.New("app: invalid billing provider name")
		}
		if err := bond.RegisterNamed(registry, payments.Category, name, provider); err != nil {
			return nil, err
		}
	}
	var redirects payments.Redirects
	if cfg.BillingRedirects != (payments.RedirectConfig{}) {
		redirects, err = payments.NewRedirects(cfg.BillingRedirects)
		if err != nil {
			return nil, err
		}
	}
	return &userBilling{catalog: plans, ledger: ledger, store: store, registry: registry, redirects: redirects}, nil
}

func (h handlers) mountUserBilling(r chi.Router) {
	limit := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.self(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			w.Header().Set("Referrer-Policy", "no-referrer")
			if h.limiter.allow(w, r, "billing", viewer.UserID, 30) {
				next(w, r, viewer)
			}
		})
	}
	r.Patch("/users/{id}/plan", limit(h.updateUserPlan))
	r.Get("/users/{id}/verify-payment/{provider}", limit(h.verifyUserPayment))
	r.Post("/users/{id}/verify-payment/{provider}", limit(h.verifyUserPayment))
	r.Post("/users/{id}/billing-portal/{provider}", limit(h.userBillingPortal))
	r.Post("/users/payment-notification/{provider}", h.userPaymentNotification)
}

func (h handlers) mountPortableBillingFallbacks(r chi.Router) {
	r.Patch("/users/{id}/plan", h.auth.self(h.updatePortablePlan))
	verify := h.auth.self(func(w http.ResponseWriter, _ *http.Request, _ identity) {
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "user.payment.verificationFailed", "Could not verify the payment.")
	})
	r.Get("/users/{id}/verify-payment/{provider}", verify)
	r.Post("/users/{id}/verify-payment/{provider}", verify)
	r.Post("/users/payment-notification/{provider}", func(w http.ResponseWriter, _ *http.Request) {
		// With no notification verifier, the portable Hono guard rejects delivery.
		httpmiddleware.WriteJSON(w, http.StatusInternalServerError, object{"error": "Internal Server Error"})
	})
}

func (h handlers) updatePortablePlan(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		PlanKey *string `json:"planKey"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	if input.PlanKey == nil {
		httpmiddleware.WriteError(w, http.StatusBadRequest, planRequiredKey, "Plan key is required.")
		return
	}
	if *input.PlanKey != "" {
		userError(w, http.StatusBadRequest, "failedToUpdatePlan", "Could not update the plan.")
		return
	}
	updatedAt := resourcewire.Time(h.clock().UTC())
	fields := object{"planKey": "", "planAutoRenews": false, "updatedAt": updatedAt}
	user, err := h.store.updateUser(r.Context(), viewer.UserID, "", fields)
	if err != nil || user == nil {
		httpmiddleware.WriteError(w, http.StatusBadRequest, "resource.error.unableToUpdate", "Unable to update User.")
		return
	}
	h.invalidatePlan(viewer.UserID)
	recordUserEvent(h.resourceEvents, "user.plan_updated", viewer.UserID, map[string]any{"newPlanKey": ""})
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": fields})
}

func (h handlers) updateUserPlan(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		PlanKey  *string `json:"planKey"`
		Quantity int     `json:"quantity"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	if input.PlanKey == nil {
		httpmiddleware.WriteError(w, 400, planRequiredKey, "Plan key is required.")
		return
	}
	plan, found := h.billing.catalog.FindByKey(*input.PlanKey)
	if !found {
		httpmiddleware.WriteError(w, 400, "user.error.invalidPlan", "Invalid plan.")
		return
	}
	ctx := r.Context()
	if plan.Key == "" {
		props, err := h.downgradeUserPlan(ctx, viewer.UserID)
		billingResult(w, err, 200, object{"props": props}, "user.error.failedToUpdatePlan", "Could not update the plan.")
		return
	}
	provider, ok := bond.GetNamed[payments.CheckoutProvider](h.billing.registry, payments.Category, plan.Platform)
	if !ok {
		httpmiddleware.WriteError(w, 400, "user.error.subscriptionActivationRequiresVerification", "Subscription activation must go through receipt verification.")
		return
	}
	placeholder := ""
	if plan.Platform == "stripe" {
		placeholder = "{CHECKOUT_SESSION_ID}"
	}
	redirects, err := h.billing.redirects.Checkout(plan.Platform, placeholder)
	if err != nil {
		billingResult(w, err, 0, nil, "user.error.failedToUpdatePlan", "Could not update the plan.")
		return
	}
	existing, err := h.billing.ledger.FindByUser(ctx, viewer.UserID, plan.Platform)
	if err != nil {
		billingResult(w, err, 0, nil, "user.error.failedToUpdatePlan", "Could not update the plan.")
		return
	}
	price := plan.ProductID
	if len(plan.PriceIDs) > 0 {
		price = plan.PriceIDs[0]
	}
	quantity := max(1, input.Quantity)
	if quantity > 100 {
		httpmiddleware.WriteError(w, 400, "user.error.failedToUpdateSubscription", "Could not update the subscription.")
		return
	}
	customer := savedCustomer(existing)
	window := strconv.FormatInt(h.clock().Unix()/300, 10)
	if change, ok := provider.(payments.HostedSubscriptionChangeProvider); ok && existing != nil && existing.TransactionID != "" {
		input := payments.SubscriptionChange{SubscriptionID: existing.TransactionID, CustomerID: customer, PriceID: price,
			Quantity: quantity, IdempotencyKey: billingKey("user-plan-change", plan.Platform, viewer.UserID, existing.TransactionID, price, strconv.Itoa(quantity), window)}
		revised, err := change.ChangeHostedSubscription(ctx, payments.HostedSubscriptionChange{SubscriptionChange: input, BuyerID: viewer.UserID})
		if !errors.Is(err, payments.ErrSubscriptionEnded) {
			h.finishHostedPlanChange(w, r, viewer, plan, input, revised, err)
			return
		}
	}
	retry := billingKey("user-plan", plan.Platform, viewer.UserID, price, strconv.Itoa(quantity), customer, redirects.SuccessURL, redirects.CancelURL, window)
	result, err := provider.CreateCheckout(ctx, payments.Checkout{PriceID: price, Quantity: quantity, CustomerID: customer,
		ReferenceID: viewer.UserID, SuccessURL: redirects.SuccessURL, CancelURL: redirects.CancelURL,
		IdempotencyKey: retry, Metadata: map[string]string{"go-user-id": "go-" + viewer.UserID}})
	if err == nil && !safeBillingURL(result.URL) {
		err = payments.ErrInvalidProof
	}
	billingResult(w, err, 201, object{"checkoutUrl": result.URL}, "user.error.failedToUpdateSubscription", "Could not update the subscription.")
}

func (h handlers) finishHostedPlanChange(w http.ResponseWriter, r *http.Request, viewer identity, plan payments.Plan,
	input payments.SubscriptionChange, result payments.HostedSubscriptionResult, err error) {
	const key, message = "user.error.failedToUpdateSubscription", "Could not update the subscription."
	if err != nil || result.CheckoutURL != "" {
		if err == nil && !safeBillingURL(result.CheckoutURL) {
			err = payments.ErrInvalidProof
		}
		billingResult(w, err, 201, object{"checkoutUrl": result.CheckoutURL}, key, message)
		return
	}
	current := result.Subscription
	if !current.Active || current.ID != input.SubscriptionID || input.CustomerID == "" {
		billingResult(w, payments.ErrInvalidProof, 400, nil, key, message)
		return
	}
	verified := payments.Verified{TransactionID: current.ID, BuyerRef: viewer.UserID, CustomerID: input.CustomerID,
		AutoRenews: &current.WillRenew, ProductID: current.ProductID, PriceID: input.PriceID}
	if current.CurrentPeriodEnd != nil {
		expires := time.UnixMilli(*current.CurrentPeriodEnd).UTC()
		if !expires.After(h.clock()) {
			billingResult(w, payments.ErrInvalidProof, 400, nil, key, message)
			return
		}
		verified.ExpiresAt = &expires
	}
	ctx := r.Context()
	err = h.applyVerifiedPlan(ctx, viewer.UserID, plan.Platform, payments.HostedSubscription, plan, verified, nil)
	var props object
	if err == nil {
		h.invalidatePlan(viewer.UserID)
		props, err = h.store.user(ctx, viewer.UserID)
	}
	billingResult(w, err, 200, object{"props": props}, key, message)
}

func (h handlers) downgradeUserPlan(ctx context.Context, user string) (object, error) {
	err := h.billing.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, tx, user)
		if err != nil {
			return err
		}
		if !locked {
			return errBillingOwnership
		}
		props, err := tx.FindByID(ctx, "users", user)
		if err != nil || props == nil {
			return err
		}
		current, _ := props["planKey"].(string)
		plan, found := h.billing.catalog.FindByKey(current)
		if found && plan.Platform != "" && resourcewire.Bool(props["planAutoRenews"]) {
			if canceler, ok := bond.GetNamed[payments.CancellationProvider](h.billing.registry, payments.Category, plan.Platform); ok {
				previous, err := h.billing.ledger.FindByUserIn(ctx, tx, user, plan.Platform)
				if err != nil {
					return err
				}
				if previous == nil || previous.TransactionID == "" {
					return payments.ErrInvalidProof
				}
				call, cancel := context.WithTimeout(ctx, 10*time.Second)
				if owned, ok := canceler.(payments.OwnedCancellationProvider); ok {
					_, err = owned.CancelOwnedSubscription(call, payments.SubscriptionOwner{
						SubscriptionID: previous.TransactionID, CustomerID: savedCustomer(previous), BuyerID: user,
					})
					if errors.Is(err, payments.ErrSubscriptionEnded) {
						err = nil
					}
				} else {
					_, err = canceler.CancelSubscription(call, previous.TransactionID)
				}
				cancel()
				if err != nil {
					return err
				}
			}
		}
		now := h.clock().UTC()
		expires, _ := time.Parse(time.RFC3339Nano, resourcewire.Time(props["planExpiresAt"]))
		fields := database.Record{"planAutoRenews": false, "updatedAt": now}
		if !expires.After(now) {
			fields["planKey"], fields["planExpiresAt"] = "", nil
		}
		_, err = tx.UpdateByID(ctx, "users", user, fields)
		return err
	})
	if err != nil {
		return nil, err
	}
	h.invalidatePlan(user)
	return h.store.user(ctx, user)
}

func (h handlers) userBillingPortal(w http.ResponseWriter, r *http.Request, viewer identity) {
	platform := chi.URLParam(r, "provider")
	provider, ok := bond.GetNamed[payments.PortalProvider](h.billing.registry, payments.Category, platform)
	if !ok {
		httpmiddleware.WriteError(w, 400, "user.payment.portalNotSupported", "This provider does not offer a billing portal.")
		return
	}
	var input struct {
		ReturnPath string `json:"returnPath"`
	}
	if !parseOptionalJSON(r, w, &input) {
		return
	}
	ctx := r.Context()
	record, err := h.billing.ledger.FindByUser(ctx, viewer.UserID, platform)
	if err != nil {
		billingResult(w, err, 0, nil, "user.payment.portalFailed", "Could not open the billing portal.")
		return
	}
	customer := savedCustomer(record)
	if customer == "" {
		httpmiddleware.WriteError(w, 404, "user.payment.noBillingAccount", "No billing account found for this user.")
		return
	}
	returnURL, err := h.billing.redirects.BillingPortal(input.ReturnPath)
	if err != nil {
		billingResult(w, err, 0, nil, "user.payment.portalFailed", "Could not open the billing portal.")
		return
	}
	session, err := provider.Portal(ctx, customer, returnURL)
	if err == nil && !safeBillingURL(session.URL) {
		err = payments.ErrInvalidProof
	}
	billingResult(w, err, 200, session, "user.payment.portalFailed", "Could not open the billing portal.")
}

func (h handlers) verifyUserPayment(w http.ResponseWriter, r *http.Request, viewer identity) {
	platform := chi.URLParam(r, "provider")
	provider, found := bond.GetNamed[payments.Verifier](h.billing.registry, payments.Category, platform)
	if !found {
		httpmiddleware.WriteError(w, 503, "user.payment.verificationNotConfigured", "Payment verification is unavailable for this provider.")
		return
	}
	var body struct {
		SubscriptionID string `json:"subscriptionId"`
		SessionID      string `json:"sessionId"`
		Receipt        string `json:"receipt"`
		PlanKey        string `json:"planKey"`
	}
	if r.Method != http.MethodGet && !parseOptionalJSON(r, w, &body) {
		return
	}
	flow := provider.VerificationFlow()
	proof := payments.Proof{BuyerRef: viewer.UserID}
	if flow == payments.HostedSubscription {
		query := r.URL.Query()
		proof.Reference = firstSet(body.SubscriptionID, body.SessionID, query.Get("subscriptionId"), query.Get("sessionId"),
			query.Get("subscription_id"), query.Get("token"))
		if proof.Reference == "" {
			httpmiddleware.WriteError(w, 400, "user.payment.subscriptionIdRequired", "Subscription ID is required.")
			return
		}
	} else if flow == payments.StoreReceipt {
		if body.Receipt == "" || body.PlanKey == "" {
			httpmiddleware.WriteError(w, 400, "user.payment.receiptAndPlanRequired", "Receipt and plan key are required.")
			return
		}
		plan, found := h.billing.catalog.FindByKey(body.PlanKey)
		if !found || plan.Platform != platform || plan.ProductID == "" {
			httpmiddleware.WriteError(w, 400, "user.payment.invalidPlan", "Invalid plan.")
			return
		}
		proof.Receipt, proof.ProductID = body.Receipt, plan.ProductID
	} else {
		httpmiddleware.WriteError(w, 503, "user.payment.verificationNotConfigured", "Payment verification is unavailable for this provider.")
		return
	}
	ctx := r.Context()
	verified, err := provider.VerifyPayment(ctx, proof)
	if err != nil || verified.TransactionID == "" || verified.ExpiresAt != nil && !verified.ExpiresAt.After(h.clock()) {
		if err == nil {
			err = payments.ErrInvalidProof
		}
		billingResult(w, err, 0, nil, "user.payment.verificationFailed", "Could not verify the payment.")
		return
	}
	plan, known := h.billing.catalog.FindByIdentifier(platform, verified.ProductID)
	if !known {
		plan, known = h.billing.catalog.FindByIdentifier(platform, verified.PriceID)
	}
	if !known || proof.ProductID != "" && plan.Key != body.PlanKey {
		httpmiddleware.WriteError(w, 400, "user.payment.unknownPlan", "The provider returned an unknown plan.")
		return
	}
	var receipt *string
	if proof.Receipt != "" {
		receipt = &proof.Receipt
	}
	err = h.applyVerifiedPlan(ctx, viewer.UserID, platform, flow, plan, verified, receipt)
	var props object
	if err == nil {
		h.invalidatePlan(viewer.UserID)
		if acknowledger, supported := provider.(payments.ReceiptAcknowledger); supported && flow == payments.StoreReceipt {
			if acknowledgeErr := acknowledger.AcknowledgeReceipt(ctx, proof); acknowledgeErr != nil {
				if log, ok := bond.Get[logger.Logger](h.billing.registry, logger.Category); ok {
					log.Log(ctx, logger.Warn, "Payment store acknowledgement failed", logger.Field{Key: "provider", Value: platform})
				}
			}
		}
		props, err = h.store.user(ctx, viewer.UserID)
	}
	billingResult(w, err, 200, object{"props": props}, "user.payment.verificationFailed", "Could not verify the payment.")
}

func (h handlers) applyVerifiedPlan(ctx context.Context, user, platform string, flow payments.VerificationFlow, plan payments.Plan, verified payments.Verified, receipt *string) error {
	productID := firstSet(verified.ProductID, verified.PriceID)
	attemptedRecord := false
	err := h.billing.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, tx, user)
		if err != nil {
			return err
		}
		if !locked {
			return errBillingOwnership
		}
		bound, err := h.billing.ledger.FindByTransactionIn(ctx, tx, platform, verified.TransactionID)
		if err != nil {
			return err
		}
		if bound != nil && bound.UserID != user {
			return payments.ErrRecordConflict
		}
		if verified.BuyerRef != "" && verified.BuyerRef != user {
			return errBillingOwnership
		}
		if flow == payments.HostedSubscription {
			record, err := h.billing.ledger.FindByUserIn(ctx, tx, user, platform)
			if err != nil {
				return err
			}
			customer := savedCustomer(record)
			if verified.CustomerID == "" || customer != "" && customer != verified.CustomerID ||
				customer == "" && (!verified.ViaCheckout || verified.BuyerRef != user) {
				return errBillingOwnership
			}
		}
		if bound == nil {
			attemptedRecord = true
			data := make(map[string]any, len(verified.Data)+1)
			maps.Copy(data, verified.Data)
			data["customerId"] = verified.CustomerID
			if err := h.billing.ledger.StoreIn(ctx, tx, payments.Record{UserID: user, Platform: platform, ProductID: productID,
				TransactionID: verified.TransactionID, Receipt: receipt, Data: data}); err != nil {
				return err
			}
		}
		row, err := tx.UpdateByID(ctx, "users", user, database.Record{"planKey": plan.Key, "planExpiresAt": verified.ExpiresAt,
			"planAutoRenews": verified.AutoRenews != nil && *verified.AutoRenews, "updatedAt": h.clock().UTC()})
		if err == nil && row.Data == nil {
			return errBillingOwnership
		}
		return err
	})
	// A successful record event represents a committed claim and entitlement.
	if attemptedRecord || errors.Is(err, payments.ErrRecordConflict) {
		h.billing.ledger.recordResult(user, platform, productID, err)
	}
	return err
}

func billingResult(w http.ResponseWriter, err error, status int, result any, key, message string) {
	if writeBillingConfiguration(w, err, "Payment provider is not configured.") {
		return
	}
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, status, result)
	case errors.Is(err, errBillingOwnership):
		httpmiddleware.WriteError(w, 403, "user.payment.subscriptionOwnershipMismatch", "This subscription does not belong to your account.")
	case errors.Is(err, payments.ErrRecordConflict):
		httpmiddleware.WriteError(w, 403, "user.payment.transactionAlreadyClaimed", "This purchase is already associated with another account.")
	case errors.Is(err, payments.ErrInvalidProof):
		httpmiddleware.WriteError(w, 400, key, message)
	default:
		httpmiddleware.WriteError(w, 500, key, message)
	}
}

func writeBillingConfiguration(w http.ResponseWriter, err error, fallback string) bool {
	if tagged, ok := payments.ConfigNotConfigured(err); ok {
		httpmiddleware.WriteJSON(w, tagged.StatusCode(), httpmiddleware.ErrorBody{Error: tagged.Error(), ErrorKey: tagged.ErrorKey()})
		return true
	}
	if !errors.Is(err, payments.ErrProviderConfig) {
		return false
	}
	httpmiddleware.WriteError(w, 503, payments.ConfigNotConfiguredKey, fallback)
	return true
}

func savedCustomer(record *payments.Record) string {
	if record == nil {
		return ""
	}
	id, _ := record.Data["customerId"].(string)
	return id
}

func firstSet(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func safeBillingURL(value string) bool {
	result, err := url.Parse(value)
	return err == nil && result.Scheme == "https" && result.Hostname() != "" && result.User == nil
}
