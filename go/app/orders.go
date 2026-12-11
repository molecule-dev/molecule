package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"golang.org/x/text/currency"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/order"
	"github.com/molecule-dev/molecule/go/resources/product"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const orderStatusCheck = `CHECK ("status" IN ('pending','confirmed','processing','shipped','delivered','cancelled','refunded'))`

var orderSchema = []string{
	`CREATE TABLE IF NOT EXISTS "orders" (
		"id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, "status" TEXT NOT NULL DEFAULT 'pending' ` + orderStatusCheck + `,
		"subtotal" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("subtotal" >= 0), "tax" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("tax" >= 0),
		"shipping" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("shipping" >= 0), "discount" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("discount" >= 0),
		"total" NUMERIC(12,2) NOT NULL DEFAULT 0, "shippingAddress" TEXT, "billingAddress" TEXT, "paymentId" VARCHAR(255), "notes" TEXT,
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_orders_user_created" ON "orders" ("userId", "createdAt" DESC)`,
	`CREATE TABLE IF NOT EXISTS "order_items" (
		"id" UUID PRIMARY KEY NOT NULL, "orderId" UUID NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
		"productId" VARCHAR(255) NOT NULL, "variantId" VARCHAR(255), "name" VARCHAR(255) NOT NULL,
		"price" NUMERIC(12,2) NOT NULL CHECK ("price" >= 0), "quantity" INTEGER NOT NULL CHECK ("quantity" >= 1), "image" TEXT,
		"position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0)
	)`,
	`CREATE TABLE IF NOT EXISTS "order_events" (
		"id" UUID PRIMARY KEY NOT NULL, "orderId" UUID NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
		"status" TEXT NOT NULL ` + orderStatusCheck + `, "metadata" TEXT, "createdAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_order_events_order_created" ON "order_events" ("orderId", "createdAt")`,
}

func migrateOrderPositions(ctx context.Context, tx database.Transaction) error {
	columns, err := schemaColumns(ctx, tx, "order_items", `SELECT * FROM "order_items" WHERE 1 = 0`)
	if err != nil {
		return err
	}
	for _, name := range columns {
		if name == "position" {
			return nil
		}
	}
	_, err = tx.Exec(ctx, `ALTER TABLE "order_items" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0)`)
	return err
}

func catalogOrderPricing(code string) (order.PriceResolver, error) {
	if code == "" {
		code = "USD"
	}
	expected, err := currency.ParseISO(code)
	if err != nil {
		return nil, errors.New("app: invalid order currency")
	}
	return func(ctx context.Context, store database.DataStore, productID string, variantID *string) (order.Quote, error) {
		item, variant, err := product.PurchaseItem(ctx, store, productID, variantID)
		if errors.Is(err, product.ErrNotFound) {
			return order.Quote{}, order.ErrUnknownProduct
		}
		if err != nil {
			return order.Quote{}, err
		}
		if item.Currency != expected.String() {
			return order.Quote{}, order.ErrUnknownProduct
		}
		name, price := item.Name, item.Price
		if variant != nil {
			name += " — " + variant.Name
			if variant.Price != nil {
				price = *variant.Price
			}
		}
		// The original Order wire unit is the catalog's smallest currency unit.
		return order.Quote{Name: name, UnitHundredths: price * 100, Image: item.ImageURL}, nil
	}, nil
}

type orderRequestKey struct{}

func newOrderService(cfg Config, store database.TransactionalDataStore, price order.PriceResolver, clock func() time.Time) (*order.Service, error) {
	if cfg.OrderLifecyclePolicy == nil {
		return order.New(store, price, cfg.OrderTerms, cfg.OrderMerchant, clock)
	}
	if cfg.OrderMerchant != nil {
		return nil, errors.New("app: configure only one order merchant policy")
	}
	return order.NewWithLifecyclePolicy(store, price, cfg.OrderTerms, func(ctx context.Context, change order.LifecycleChange) (bool, error) {
		request, _ := ctx.Value(orderRequestKey{}).(*http.Request)
		return cfg.OrderLifecyclePolicy(ctx, change, request)
	}, clock)
}

func orderRequestContext(request *http.Request) context.Context {
	return context.WithValue(request.Context(), orderRequestKey{}, request)
}

func (h handlers) mountOrders(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			orderResponse(w, 401, nil, order.ErrUnauthorized, "", "")
		})
	}
	r.Post("/orders", require(h.createOrder))
	r.Get("/orders", require(h.listOrders))
	r.Get("/orders/{id}", require(h.readOrder))
	r.Put("/orders/{id}/status", require(h.changeOrderStatus))
	r.Post("/orders/{id}/cancel", require(h.cancelOrder))
	r.Post("/orders/{id}/refund", require(h.refundOrder))
	r.Get("/orders/{id}/history", require(h.orderHistory))
}

func (h handlers) createOrder(w http.ResponseWriter, r *http.Request, viewer identity) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return
	}
	var input order.CreateInput
	if err := json.Unmarshal(raw, &input); err != nil {
		var field *json.UnmarshalTypeError
		problem := order.ErrInvalidItem
		if errors.As(err, &field) {
			switch field.Field {
			case "items":
				problem = order.ErrItemsRequired
			case "tax", "shipping", "discount":
				problem = order.ErrInvalidAmounts
			}
		}
		orderResponse(w, 400, nil, problem, "", "")
		return
	}
	result, err := h.orders.Create(r.Context(), viewer.UserID, input)
	orderResponse(w, 201, result, err, "createFailed", "Failed to create order")
}

func (h handlers) listOrders(w http.ResponseWriter, r *http.Request, viewer identity) {
	query := r.URL.Query()
	page := orderListNumber(query["page"])
	limit := orderListNumber(query["limit"])
	if limit == 0 {
		limit = 20
	}
	result, err := h.orders.List(r.Context(), viewer.UserID, order.Status(query.Get("status")),
		int(min(21_474_836, max(1, math.Trunc(page)))), int(min(100, max(1, math.Trunc(limit)))))
	orderResponse(w, 200, result, err, "listFailed", "Failed to list orders")
}

func orderListNumber(values []string) float64 {
	if len(values) != 1 {
		return 0
	}
	value := validation.QueryNumber(values[0])
	if math.IsNaN(value) {
		return 0
	}
	return value
}

func (h handlers) readOrder(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.orders.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	orderResponse(w, 200, result, err, "readFailed", "Failed to read order")
}

func (h handlers) orderHistory(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.orders.History(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	orderResponse(w, 200, result, err, "historyFailed", "Failed to get order history")
}

func (h handlers) changeOrderStatus(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		Status   json.RawMessage `json:"status"`
		Metadata map[string]any  `json:"metadata"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	var status order.Status
	if err := json.Unmarshal(input.Status, &status); err != nil {
		orderResponse(w, 400, nil, order.ErrInvalidStatus, "", "")
		return
	}
	result, err := h.orders.UpdateStatus(orderRequestContext(r), viewer.UserID, chi.URLParam(r, "id"), status, input.Metadata)
	orderResponse(w, 200, result, err, "updateStatusFailed", "Failed to update order status")
}

func (h handlers) cancelOrder(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		Reason string `json:"reason"`
	}
	if !parseOptionalJSON(r, w, &input) {
		return
	}
	var metadata map[string]any
	if input.Reason != "" {
		metadata = map[string]any{"reason": input.Reason}
	}
	result, err := h.orders.UpdateStatus(orderRequestContext(r), viewer.UserID, chi.URLParam(r, "id"), order.Cancelled, metadata)
	orderResponse(w, 200, result, err, "cancelFailed", "Failed to cancel order")
}

func (h handlers) refundOrder(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		Amount json.RawMessage `json:"amount"`
		Reason string          `json:"reason"`
	}
	if !parseOptionalJSON(r, w, &input) {
		return
	}
	amount := json.Number(input.Amount)
	if amount == "null" {
		amount = ""
	}
	result, err := h.orders.Refund(orderRequestContext(r), viewer.UserID, chi.URLParam(r, "id"), amount, input.Reason)
	orderResponse(w, 200, result, err, "refundFailed", "Failed to refund order")
}

func parseOptionalJSON(r *http.Request, w http.ResponseWriter, dest any) bool {
	if r.Body == nil || r.Body == http.NoBody || r.ContentLength == 0 {
		return true
	}
	if r.ContentLength < 0 {
		var probe [1]byte
		n, err := r.Body.Read(probe[:])
		if n == 0 && errors.Is(err, io.EOF) {
			return true
		}
		if n == 0 && err != nil {
			httpmiddleware.WriteError(w, http.StatusBadRequest, "middleware.bodyParser.invalidJson", "Invalid JSON request body.")
			return false
		}
		r.Body = struct {
			io.Reader
			io.Closer
		}{
			Reader: io.MultiReader(bytes.NewReader(probe[:n]), r.Body),
			Closer: r.Body,
		}
	}
	return httpmiddleware.ParseJSON(r, w, dest)
}

func orderResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	var transition *order.TransitionError
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, status, result)
	case errors.Is(err, order.ErrUnauthorized):
		httpmiddleware.WriteError(w, 401, "order.error.unauthorized", "Unauthorized")
	case errors.Is(err, order.ErrForbidden):
		httpmiddleware.WriteError(w, 403, "order.error.forbidden", "You do not have access to this order")
	case errors.Is(err, order.ErrMerchant):
		httpmiddleware.WriteError(w, 403, "order.error.merchantForbidden", "Merchant authorization is required to manage this order")
	case errors.Is(err, order.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "order.error.notFound", "Order not found")
	case errors.Is(err, order.ErrItemsRequired):
		httpmiddleware.WriteError(w, 400, "order.error.itemsRequired", "At least one item is required")
	case errors.Is(err, order.ErrInvalidItem):
		httpmiddleware.WriteError(w, 400, "order.error.invalidItem", "Each item must have productId, name, a non-negative price, and an integer quantity >= 1")
	case errors.Is(err, order.ErrInvalidAmounts):
		httpmiddleware.WriteError(w, 400, "order.error.invalidAmounts", "discount, tax, and shipping must be non-negative")
	case errors.Is(err, order.ErrUnknownProduct):
		httpmiddleware.WriteError(w, 400, "order.error.unknownProduct", "One or more items reference a product that is not available in the catalog")
	case errors.Is(err, order.ErrInvalidStatus):
		httpmiddleware.WriteError(w, 400, "order.error.invalidStatus", "Invalid order status")
	case errors.Is(err, order.ErrInvalidRefund):
		httpmiddleware.WriteError(w, 400, "order.error.invalidRefundAmount", "Refund amount must be between 0 and the order total")
	case errors.As(err, &transition):
		switch code {
		case "cancelFailed":
			httpmiddleware.WriteError(w, 409, "order.error.cannotCancel", fmt.Sprintf("Order cannot be cancelled from '%s' status", transition.From))
		case "refundFailed":
			httpmiddleware.WriteError(w, 409, "order.error.cannotRefund", fmt.Sprintf("Order cannot be refunded from '%s' status", transition.From))
		default:
			httpmiddleware.WriteError(w, 409, "order.error.invalidTransition", fmt.Sprintf("Cannot transition from '%s' to '%s'", transition.From, transition.To))
		}
	default:
		httpmiddleware.WriteError(w, 500, "order.error."+code, message)
	}
}
