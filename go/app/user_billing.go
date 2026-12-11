package app

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/oauth"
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
	catalog            *payment.Catalog
	ledger             *billingLedger
	store              database.TransactionalDataStore
	registry           *bond.Registry
	redirects          payments.Redirects
	notificationSecret string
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
	notificationSecret := strings.TrimSpace(cfg.PaymentNotificationSecret)
	if notificationSecret == "" {
		notificationSecret = strings.TrimSpace(os.Getenv("PAYMENT_NOTIFICATION_SECRET"))
	}
	return &userBilling{catalog: plans, ledger: ledger, store: store, registry: registry, redirects: redirects, notificationSecret: notificationSecret}, nil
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
	verify := h.auth.self(func(w http.ResponseWriter, r *http.Request, _ identity) {
		provider := chi.URLParam(r, "provider")
		writeErrorParams(w, http.StatusInternalServerError, "user.payment.verificationFailed",
			fmt.Sprintf("Payment verification failed for %s.", provider), map[string]any{"provider": provider})
	})
	r.Get("/users/{id}/verify-payment/{provider}", verify)
	r.Post("/users/{id}/verify-payment/{provider}", verify)
	r.Post("/users/{id}/billing-portal/{provider}", h.auth.self(func(w http.ResponseWriter, r *http.Request, _ identity) {
		provider := chi.URLParam(r, "provider")
		writeErrorParams(w, http.StatusInternalServerError, "user.payment.portalFailed",
			fmt.Sprintf("Could not open the %s billing portal.", provider), map[string]any{"provider": provider})
	}))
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
		writeErrorParams(w, http.StatusBadRequest, "resource.error.unableToUpdate", "Unable to update User.", map[string]any{"name": "User"})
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
	currentUser, err := h.store.user(ctx, viewer.UserID)
	if err != nil {
		billingResult(w, err, 0, nil, "user.error.failedToUpdatePlan", "Could not update the plan.", "")
		return
	}
	if currentUser == nil {
		userError(w, http.StatusNotFound, "notFound", "User not found.")
		return
	}
	previousPlanKey, _ := currentUser["planKey"].(string)
	previousPlan, _ := h.billing.catalog.FindByKey(previousPlanKey)
	if plan.Key == "" {
		props, err := h.downgradeUserPlan(ctx, viewer.UserID)
		if err == nil {
			recordUserEvent(h.resourceEvents, "user.plan_updated", viewer.UserID, analytics.Properties{
				"previousPlanKey": previousPlanKey,
				"newPlanKey":      "",
			})
		}
		billingResult(w, err, 200, object{"props": props}, "user.error.failedToUpdatePlan", "Could not update the plan.", "")
		return
	}
	if previousPlan.Platform != "" && previousPlan.Platform != plan.Platform {
		if err := h.cancelPlatformSubscription(ctx, viewer.UserID, previousPlan.Platform); err != nil {
			billingResult(w, err, 0, nil, "user.error.failedToUpdatePlan", "Could not update the plan.", previousPlan.Platform)
			return
		}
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
		billingResult(w, err, 0, nil, "user.error.failedToUpdatePlan", "Could not update the plan.", plan.Platform)
		return
	}
	existing, err := h.billing.ledger.FindByUser(ctx, viewer.UserID, plan.Platform)
	if err != nil {
		billingResult(w, err, 0, nil, "user.error.failedToUpdatePlan", "Could not update the plan.", plan.Platform)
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
	if existing != nil && existing.TransactionID != "" {
		changeInput := payments.SubscriptionChange{SubscriptionID: existing.TransactionID, CustomerID: customer, PriceID: price,
			Quantity: quantity, IdempotencyKey: billingKey("user-plan-change", plan.Platform, viewer.UserID, existing.TransactionID, price, strconv.Itoa(quantity), window)}
		if change, ok := provider.(payments.HostedSubscriptionChangeProvider); ok {
			revised, err := change.ChangeHostedSubscription(ctx, payments.HostedSubscriptionChange{SubscriptionChange: changeInput, BuyerID: viewer.UserID})
			if !errors.Is(err, payments.ErrSubscriptionEnded) {
				h.finishHostedPlanChange(w, r, viewer, previousPlanKey, plan, changeInput, revised, err)
				return
			}
		} else if change, ok := provider.(payments.SubscriptionChangeProvider); ok && customer != "" {
			updated, err := change.ChangeSubscription(ctx, changeInput)
			if !errors.Is(err, payments.ErrSubscriptionEnded) {
				h.finishHostedPlanChange(w, r, viewer, previousPlanKey, plan, changeInput, payments.HostedSubscriptionResult{Subscription: updated}, err)
				return
			}
		}
	}
	retry := billingKey("user-plan", plan.Platform, viewer.UserID, price, strconv.Itoa(quantity), customer, redirects.SuccessURL, redirects.CancelURL, window)
	result, err := provider.CreateCheckout(ctx, payments.Checkout{PriceID: price, Quantity: quantity, CustomerID: customer,
		ReferenceID: viewer.UserID, SuccessURL: redirects.SuccessURL, CancelURL: redirects.CancelURL,
		IdempotencyKey: retry, Metadata: map[string]string{"go-user-id": "go-" + viewer.UserID}})
	if err == nil && !safeBillingURL(result.URL) {
		err = payments.ErrInvalidProof
	}
	if err == nil {
		recordUserEvent(h.resourceEvents, "user.plan_checkout_created", viewer.UserID, analytics.Properties{
			"previousPlanKey": previousPlanKey,
			"newPlanKey":      plan.Key,
			"platformKey":     plan.Platform,
		})
	} else {
		recordUserEvent(h.resourceEvents, "user.plan_update_failed", viewer.UserID, analytics.Properties{
			"previousPlanKey": previousPlanKey,
			"newPlanKey":      plan.Key,
			"platformKey":     plan.Platform,
		})
	}
	billingResult(w, err, 201, object{"checkoutUrl": result.URL}, "user.error.failedToUpdateSubscription", "Could not update the subscription.", plan.Platform)
}

func (h handlers) cancelPlatformSubscription(ctx context.Context, user, platform string) error {
	canceler, ok := bond.GetNamed[payments.CancellationProvider](h.billing.registry, payments.Category, platform)
	if !ok {
		return nil
	}
	previous, err := h.billing.ledger.FindByUser(ctx, user, platform)
	if err != nil || previous == nil || previous.TransactionID == "" {
		return err
	}
	call, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if owned, ok := canceler.(payments.OwnedCancellationProvider); ok {
		_, err = owned.CancelOwnedSubscription(call, payments.SubscriptionOwner{
			SubscriptionID: previous.TransactionID, CustomerID: savedCustomer(previous), BuyerID: user,
		})
	} else {
		_, err = canceler.CancelSubscription(call, previous.TransactionID)
	}
	if errors.Is(err, payments.ErrSubscriptionEnded) {
		return nil
	}
	return err
}

func (h handlers) finishHostedPlanChange(w http.ResponseWriter, r *http.Request, viewer identity, previousPlanKey string, plan payments.Plan,
	input payments.SubscriptionChange, result payments.HostedSubscriptionResult, err error) {
	const key, message = "user.error.failedToUpdateSubscription", "Could not update the subscription."
	propsMap := analytics.Properties{
		"previousPlanKey": previousPlanKey,
		"newPlanKey":      plan.Key,
		"platformKey":     plan.Platform,
	}
	if err != nil || result.CheckoutURL != "" {
		if err == nil && !safeBillingURL(result.CheckoutURL) {
			err = payments.ErrInvalidProof
		}
		if err == nil {
			recordUserEvent(h.resourceEvents, "user.plan_checkout_created", viewer.UserID, propsMap)
		} else {
			recordUserEvent(h.resourceEvents, "user.plan_update_failed", viewer.UserID, propsMap)
		}
		billingResult(w, err, 201, object{"checkoutUrl": result.CheckoutURL}, key, message, plan.Platform)
		return
	}
	current := result.Subscription
	if !current.Active || current.ID != input.SubscriptionID || input.CustomerID == "" {
		recordUserEvent(h.resourceEvents, "user.plan_update_failed", viewer.UserID, propsMap)
		billingResult(w, payments.ErrInvalidProof, 400, nil, key, message, plan.Platform)
		return
	}
	verified := payments.Verified{TransactionID: current.ID, BuyerRef: viewer.UserID, CustomerID: input.CustomerID,
		AutoRenews: &current.WillRenew, ProductID: current.ProductID, PriceID: input.PriceID}
	if current.CurrentPeriodEnd != nil {
		expires := time.UnixMilli(*current.CurrentPeriodEnd).UTC()
		if !expires.After(h.clock()) {
			recordUserEvent(h.resourceEvents, "user.plan_update_failed", viewer.UserID, propsMap)
			billingResult(w, payments.ErrInvalidProof, 400, nil, key, message, plan.Platform)
			return
		}
		verified.ExpiresAt = &expires
	}
	ctx := r.Context()
	err = h.applyVerifiedPlan(ctx, viewer.UserID, plan.Platform, payments.HostedSubscription, plan, verified, nil)
	var props object
	if err == nil {
		h.invalidatePlan(viewer.UserID)
		recordUserEvent(h.resourceEvents, "user.plan_updated", viewer.UserID, propsMap)
		props, err = h.store.user(ctx, viewer.UserID)
	} else {
		recordUserEvent(h.resourceEvents, "user.plan_update_failed", viewer.UserID, propsMap)
	}
	billingResult(w, err, 200, object{"props": props}, key, message, plan.Platform)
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
	rawProvider, bonded := bond.GetNamed[any](h.billing.registry, payments.Category, platform)
	if !bonded {
		writeErrorParams(w, http.StatusInternalServerError, "user.payment.portalFailed",
			fmt.Sprintf("Could not open the %s billing portal.", platform), map[string]any{"provider": platform})
		return
	}
	provider, ok := rawProvider.(payments.PortalProvider)
	if !ok {
		writeErrorParams(w, http.StatusBadRequest, "user.payment.portalNotSupported",
			fmt.Sprintf("%s does not offer a billing portal.", platform), map[string]any{"provider": platform})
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
		billingResult(w, err, 0, nil, "user.payment.portalFailed", fmt.Sprintf("Could not open the %s billing portal.", platform), platform)
		return
	}
	customer := savedCustomer(record)
	if customer == "" {
		writeErrorParams(w, http.StatusNotFound, "user.payment.noBillingAccount",
			fmt.Sprintf("No %s billing account found for this user.", platform), map[string]any{"provider": platform})
		return
	}
	returnURL, err := h.billing.redirects.BillingPortal(input.ReturnPath)
	if err != nil {
		billingResult(w, err, 0, nil, "user.payment.portalFailed", fmt.Sprintf("Could not open the %s billing portal.", platform), platform)
		return
	}
	session, err := provider.Portal(ctx, customer, returnURL)
	if err == nil && session.URL == "" {
		writeErrorParams(w, http.StatusNotFound, "user.payment.noBillingAccount",
			fmt.Sprintf("No %s billing account found for this user.", platform), map[string]any{"provider": platform})
		return
	}
	if err == nil && !safeBillingURL(session.URL) {
		err = payments.ErrInvalidProof
	}
	if err == nil {
		recordUserEvent(h.resourceEvents, "payment.portal_opened", viewer.UserID, analytics.Properties{"provider": platform})
	}
	billingResult(w, err, 200, session, "user.payment.portalFailed", fmt.Sprintf("Could not open the %s billing portal.", platform), platform)
}

func (h handlers) verifyUserPayment(w http.ResponseWriter, r *http.Request, viewer identity) {
	platform := chi.URLParam(r, "provider")
	providerParams := map[string]any{"provider": platform}
	provider, found := bond.GetNamed[payments.Verifier](h.billing.registry, payments.Category, platform)
	if !found {
		writeErrorParams(w, 503, "user.payment.verificationNotConfigured",
			fmt.Sprintf("Payment verification is not configured for %s.", platform), providerParams)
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
			writeErrorParams(w, 400, "user.payment.subscriptionIdRequired", "subscriptionId is required.", providerParams)
			return
		}
	} else if flow == payments.StoreReceipt {
		if body.Receipt == "" || body.PlanKey == "" {
			writeErrorParams(w, 400, "user.payment.receiptAndPlanRequired", "receipt and planKey are required.", providerParams)
			return
		}
		plan, found := h.billing.catalog.FindByKey(body.PlanKey)
		if !found || plan.Platform != platform || plan.ProductID == "" {
			writeErrorParams(w, 400, "user.payment.invalidPlan", fmt.Sprintf("Invalid plan for %s.", platform), providerParams)
			return
		}
		proof.Receipt, proof.ProductID = body.Receipt, plan.ProductID
	} else {
		writeErrorParams(w, 503, "user.payment.verificationNotConfigured",
			fmt.Sprintf("Payment verification is not configured for %s.", platform), providerParams)
		return
	}
	ctx := r.Context()
	verified, err := provider.VerifyPayment(ctx, proof)
	if err != nil || verified.TransactionID == "" || verified.ExpiresAt != nil && !verified.ExpiresAt.After(h.clock()) {
		if err == nil {
			err = payments.ErrInvalidProof
		}
		if _, isCfg := payments.ConfigNotConfigured(err); !isCfg && !errors.Is(err, payments.ErrProviderConfig) {
			recordUserEvent(h.resourceEvents, "payment.verification_failed", viewer.UserID, analytics.Properties{"provider": platform})
		}
		billingResult(w, err, 0, nil, "user.payment.verificationFailed", fmt.Sprintf("Payment verification failed for %s.", platform), platform)
		return
	}
	plan, known := h.billing.catalog.FindByIdentifier(platform, verified.ProductID)
	if !known {
		plan, known = h.billing.catalog.FindByIdentifier(platform, verified.PriceID)
	}
	if !known || proof.ProductID != "" && plan.Key != body.PlanKey {
		writeErrorParams(w, 400, "user.payment.unknownPlan", "Unknown plan.", providerParams)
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
		recordUserEvent(h.resourceEvents, "payment.verified", viewer.UserID, analytics.Properties{
			"provider":  platform,
			"productId": firstSet(verified.ProductID, verified.PriceID),
			"planKey":   plan.Key,
		})
		if acknowledger, supported := provider.(payments.ReceiptAcknowledger); supported && flow == payments.StoreReceipt {
			if acknowledgeErr := acknowledger.AcknowledgeReceipt(ctx, proof); acknowledgeErr != nil {
				if log, ok := bond.Get[logger.Logger](h.billing.registry, logger.Category); ok {
					log.Log(ctx, logger.Warn, "Payment store acknowledgement failed", logger.Field{Key: "provider", Value: platform})
				}
			}
		}
		props, err = h.store.user(ctx, viewer.UserID)
	} else if errors.Is(err, errBillingOwnership) || errors.Is(err, payments.ErrRecordConflict) {
		recordUserEvent(h.resourceEvents, "payment.verification_ownership_rejected", viewer.UserID, analytics.Properties{"provider": platform})
	}
	billingResult(w, err, 200, object{"props": props}, "user.payment.verificationFailed", fmt.Sprintf("Payment verification failed for %s.", platform), platform)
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

func billingResult(w http.ResponseWriter, err error, status int, result any, key, message, platform string) {
	if writeBillingConfiguration(w, err, "Payment provider is not configured.") {
		return
	}
	var params map[string]any
	if platform != "" {
		params = map[string]any{"provider": platform}
	}
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, status, result)
	case errors.Is(err, errBillingOwnership):
		writeErrorParams(w, 403, "user.payment.subscriptionOwnershipMismatch", "This subscription does not belong to your account.", params)
	case errors.Is(err, payments.ErrRecordConflict):
		writeErrorParams(w, 403, "user.payment.transactionAlreadyClaimed", "This purchase is already associated with another account.", params)
	case errors.Is(err, payments.ErrInvalidProof):
		writeErrorParams(w, 400, key, message, params)
	default:
		writeErrorParams(w, 500, key, message, params)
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
	return err == nil && oauth.TrustedURL(result)
}
