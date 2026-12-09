package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	requestvalidation "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/resources/invoice"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var invoiceSchema = []string{
	`CREATE TABLE IF NOT EXISTS "invoices" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "client_id" VARCHAR(255) NOT NULL, "number" VARCHAR(64) NOT NULL,
		"status" VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft','sent','partial','paid','overdue','void')),
		"items" JSONB NOT NULL DEFAULT '[]', "subtotal" NUMERIC(12,2) NOT NULL DEFAULT 0,
		"tax_rate" NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK ("tax_rate" BETWEEN 0 AND 100),
		"tax_amount" NUMERIC(12,2) NOT NULL DEFAULT 0, "total" NUMERIC(12,2) NOT NULL DEFAULT 0,
		"amount_paid" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("amount_paid" >= 0), "currency" VARCHAR(8) NOT NULL DEFAULT 'USD',
		"issue_date" DATE NOT NULL DEFAULT CURRENT_DATE, "due_date" DATE, "paid_at" TIMESTAMPTZ, "notes" TEXT,
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "invoices_user_id_index" ON "invoices" ("user_id")`,
	`CREATE INDEX IF NOT EXISTS "invoices_user_number_index" ON "invoices" ("user_id", "number")`,
	`CREATE INDEX IF NOT EXISTS "invoices_client_id_index" ON "invoices" ("client_id")`,
	`CREATE INDEX IF NOT EXISTS "invoices_status_index" ON "invoices" ("status")`,
	`CREATE INDEX IF NOT EXISTS "invoices_issue_date_index" ON "invoices" ("issue_date")`,
	`CREATE TABLE IF NOT EXISTS "invoice_sequences" ("id" UUID PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
		"last_number" BIGINT NOT NULL CHECK ("last_number" > 0))`,
}

func (h handlers) mountInvoices(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteJSON(w, 401, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
		})
	}
	r.Get("/invoices", require(h.listInvoices))
	r.Get("/invoices/{id}", require(h.readInvoice))
	r.Post("/invoices", require(h.createInvoice))
	r.Put("/invoices/{id}", require(h.updateInvoice))
	r.Delete("/invoices/{id}", require(h.deleteInvoice))
	r.Post("/invoices/{id}/payment", require(h.recordInvoicePayment))
}

func (h handlers) listInvoices(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	query := invoice.Query{
		ClientID: invoiceQueryValue(params["client_id"]), Status: invoice.Status(invoiceQueryValue(params["status"])),
		Page: invoicePage(params["page"]), Limit: invoicePage(params["limit"]),
	}
	value, err := h.invoices.List(r.Context(), viewer.UserID, query)
	invoiceResponse(w, 200, value, err)
}

func invoiceQueryValue(values []string) string {
	if len(values) != 1 {
		return ""
	}
	return values[0]
}

func invoicePage(values []string) int64 {
	number := validation.QueryNumber(invoiceQueryValue(values))
	if number == 0 || math.IsNaN(number) || math.IsInf(number, 0) {
		return 0
	}
	return int64(min(float64(math.MaxInt32), max(1, math.Trunc(number))))
}

func (h handlers) readInvoice(w http.ResponseWriter, r *http.Request, viewer identity) {
	value, err := h.invoices.Get(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	invoiceResponse(w, 200, value, err)
}

func (h handlers) createInvoice(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := parseInvoice(w, r, invoice.DecodeCreate)
	if !ok {
		return
	}
	value, err := h.invoices.Create(r.Context(), viewer.UserID, input)
	invoiceResponse(w, 201, value, err)
}

func (h handlers) updateInvoice(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := parseInvoice(w, r, invoice.DecodeUpdate)
	if !ok {
		return
	}
	value, err := h.invoices.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	invoiceResponse(w, 200, value, err)
}

func (h handlers) deleteInvoice(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.invoices.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	invoiceResponse(w, 204, nil, err)
}

func (h handlers) recordInvoicePayment(w http.ResponseWriter, r *http.Request, viewer identity) {
	amount, ok := parseInvoice(w, r, invoice.DecodePayment)
	if !ok {
		return
	}
	value, err := h.invoices.RecordPayment(r.Context(), viewer.UserID, chi.URLParam(r, "id"), amount)
	invoiceResponse(w, 200, value, err)
}

func parseInvoice[T any](w http.ResponseWriter, r *http.Request, decode func(json.RawMessage) (T, []validation.Issue)) (T, bool) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		var empty T
		return empty, false
	}
	input, issues := decode(raw)
	if len(issues) != 0 {
		requestvalidation.WriteFailure(w, requestvalidation.Options{}, issues)
		return input, false
	}
	return input, true
}

func invoiceResponse(w http.ResponseWriter, status int, value any, err error) {
	var invalid *invoice.InvalidInput
	tagged, public := httpmiddleware.ClassifyTaggedError(err)
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case public:
		httpmiddleware.WriteJSON(w, tagged.Status, tagged.Body)
	case errors.As(err, &invalid):
		httpmiddleware.WriteJSON(w, 400, object{"error": httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"),
			"errors": []object{{"field": invalid.Field, "message": invalid.Message, "code": invalid.Code}}})
	case errors.Is(err, invoice.ErrNotFound):
		httpmiddleware.WriteJSON(w, 404, object{"error": httpmiddleware.ErrorMessage(w, "invoice.notFound", "Invoice not found")})
	default:
		httpmiddleware.WriteError(w, 500, "server.error.internal", "Internal server error.")
	}
}
