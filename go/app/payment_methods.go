package app

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/paymentmethod"
)

var paymentMethodsSchema = []string{
	`CREATE TABLE IF NOT EXISTS "payment_methods" (
		"id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, "provider" TEXT NOT NULL, "providerCustomerId" TEXT NOT NULL,
		"providerPaymentMethodId" TEXT NOT NULL, "last4" TEXT NOT NULL, "brand" TEXT NOT NULL,
		"expMonth" INTEGER NOT NULL CHECK ("expMonth" BETWEEN 1 AND 12), "expYear" INTEGER NOT NULL CHECK ("expYear" > 0),
		"isDefault" BOOLEAN NOT NULL DEFAULT FALSE, "createdAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "payment_methods_userId_idx" ON "payment_methods" ("userId")`,
	`CREATE INDEX IF NOT EXISTS "payment_methods_customer_idx" ON "payment_methods" ("provider", "providerCustomerId")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "payment_methods_providerPaymentMethodId_idx" ON "payment_methods" ("providerPaymentMethodId")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "payment_methods_userId_default_idx" ON "payment_methods" ("userId") WHERE "isDefault" = TRUE`,
	`CREATE TABLE IF NOT EXISTS "payment_method_customers" (
		"userId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
		"provider" VARCHAR(32) NOT NULL, "customerId" VARCHAR(255) NOT NULL,
		PRIMARY KEY ("userId", "provider"), UNIQUE ("provider", "customerId")
	)`,
}

func migratePaymentMethodCustomers(ctx context.Context, tx database.Transaction) error {
	columns, err := schemaColumns(ctx, tx, "payment_method_customers", `SELECT * FROM "payment_method_customers" WHERE 1 = 0`)
	if err != nil || !slices.Contains(columns, "providerCustomerId") {
		return err
	}
	_, err = tx.Exec(ctx, `ALTER TABLE "payment_method_customers" RENAME COLUMN "providerCustomerId" TO "customerId"`)
	return err
}

func (h handlers) mountPaymentMethods(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Referrer-Policy", "no-referrer")
			next(w, r, viewer)
		}, func(w http.ResponseWriter) {
			w.Header().Set("Cache-Control", "no-store")
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Post("/me/payment-methods/setup-intent", require(h.createPaymentMethodSetup))
	r.Get("/me/payment-methods", require(h.listPaymentMethods))
	r.Put("/me/payment-methods/{id}/default", require(h.defaultPaymentMethod))
	r.Delete("/me/payment-methods/{id}", require(h.deletePaymentMethod))
}

func (h handlers) createPaymentMethodSetup(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.limiter.provider.Consume(r.Context(), "resource:payment-method:setup-intent:actor:"+viewer.UserID, 1, ratelimit.Override{})
	if err != nil {
		httpmiddleware.WriteError(w, 503, "config.notConfigured", "Payment method setup is temporarily unavailable")
		return
	}
	w.Header().Set("RateLimit-Limit", strconv.FormatInt(result.Total, 10))
	w.Header().Set("RateLimit-Remaining", strconv.FormatInt(result.Remaining, 10))
	w.Header().Set("RateLimit-Reset", strconv.FormatInt((result.ResetAt.UnixMilli()+999)/1000, 10))
	if !result.Allowed {
		w.Header().Set("Retry-After", strconv.FormatInt(max(1, result.RetryAfter), 10))
		httpmiddleware.WriteError(w, 429, "rateLimit.error.tooManyRequests", "Too many requests. Please try again later.")
		return
	}
	intent, err := h.paymentMethods.CreateSetup(r.Context(), viewer.UserID)
	paymentMethodResponse(w, 201, intent, err, "setupIntentFailed", "Failed to create setup intent")
}

func (h handlers) listPaymentMethods(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.paymentMethods.List(r.Context(), viewer.UserID)
	paymentMethodResponse(w, 200, result, err, "listFailed", "Failed to list payment methods")
}

func (h handlers) defaultPaymentMethod(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.paymentMethods.SetDefault(r.Context(), viewer.UserID, resourcePathParameter(r, "id"))
	paymentMethodResponse(w, 200, result, err, "setDefaultFailed", "Failed to set default payment method")
}

func (h handlers) deletePaymentMethod(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.paymentMethods.Delete(r.Context(), viewer.UserID, resourcePathParameter(r, "id"))
	paymentMethodResponse(w, 204, nil, err, "deleteFailed", "Failed to delete payment method")
}

func paymentMethodResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	if writeBillingConfiguration(w, err, "Payment provider is not configured") {
		return
	}
	switch {
	case errors.Is(err, paymentmethod.ErrUnauthorized):
		httpmiddleware.WriteError(w, 401, "paymentMethod.error.unauthorized", "Unauthorized")
	case errors.Is(err, paymentmethod.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "paymentMethod.error.notFound", "Payment method not found")
	case errors.Is(err, paymentmethod.ErrSetupUnavailable):
		httpmiddleware.WriteError(w, 503, "paymentMethod.error.setupIntentFailed", "A payment method setup provider is not configured.")
	case errors.Is(err, payments.ErrInvalidSetup):
		httpmiddleware.WriteError(w, 502, "paymentMethod.error.setupIntentFailed", "The payment provider returned an invalid setup intent.")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "paymentMethod.error."+code, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
