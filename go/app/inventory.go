package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/inventory"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var inventorySchema = []string{
	`CREATE TABLE IF NOT EXISTS "inventory_stock" (
		"id" UUID PRIMARY KEY NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
		"total" INTEGER NOT NULL DEFAULT 0 CHECK ("total" >= 0),
		"reserved" INTEGER NOT NULL DEFAULT 0 CHECK ("reserved" >= 0 AND "reserved" <= "total"),
		"lowStockThreshold" INTEGER NOT NULL DEFAULT 10 CHECK ("lowStockThreshold" >= 0),
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL, UNIQUE ("productId", "variantId")
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_inventory_stock_product_without_variant"
		ON "inventory_stock" ((CAST(CASE WHEN "variantId" IS NULL THEN "productId" END AS TEXT)))`,
	`CREATE TABLE IF NOT EXISTS "inventory_reservations" (
		"id" UUID PRIMARY KEY NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT, "orderId" TEXT NOT NULL,
		"quantity" INTEGER NOT NULL CHECK ("quantity" >= 1), "userId" TEXT CHECK (length("userId") > 0),
		"createdAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "inventory_movements" (
		"id" UUID PRIMARY KEY NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
		"type" TEXT NOT NULL CHECK ("type" IN ('adjustment','reservation','release','confirmation')),
		"quantity" INTEGER NOT NULL, "reason" TEXT, "referenceId" TEXT, "createdAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_inventory_movements_product_created" ON "inventory_movements" ("productId", "createdAt" DESC)`,
}

type inventoryEditor func(http.ResponseWriter, *http.Request, *inventory.Editor)

type stockQuantity int64

func (quantity *stockQuantity) UnmarshalJSON(data []byte) error {
	const maxExact = 1<<53 - 1
	var value float64
	if err := json.Unmarshal(data, &value); err != nil || math.Abs(value) > maxExact || value != math.Trunc(value) {
		return errors.New("inventory quantity must be a whole number")
	}
	*quantity = stockQuantity(value)
	return nil
}

func decodeStockAdjustment(raw []byte) (inventory.Adjustment, error) {
	var input struct {
		ProductID string         `json:"productId"`
		VariantID *string        `json:"variantId"`
		Quantity  *stockQuantity `json:"quantity"`
		Type      string         `json:"type"`
		Reason    *string        `json:"reason"`
	}
	err := json.Unmarshal(raw, &input)
	result := inventory.Adjustment{ProductID: input.ProductID, VariantID: input.VariantID, Type: input.Type, Reason: input.Reason}
	if err == nil && input.Quantity != nil {
		quantity := int64(*input.Quantity)
		result.Quantity = &quantity
	}
	return result, err
}

func (h handlers) inventoryAdmin(next inventoryEditor) http.HandlerFunc {
	return h.auth.require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
		editor, err := h.inventory.SessionEditor(r.Context(), viewer.Claims)
		if err != nil {
			inventoryResponse(w, 403, nil, err, "", "")
			return
		}
		next(w, r, editor)
	})
}

func (h handlers) mountInventory(r chi.Router) {
	r.Get("/inventory/{productId}", h.auth.require(h.getStock))
	r.Put("/inventory/{productId}", h.inventoryAdmin(h.updateStock))
	r.Post("/inventory/{productId}/reserve", h.auth.require(h.reserveStock))
	r.Delete("/inventory/reservations/{reservationId}", h.auth.require(h.releaseStock))
	r.Post("/inventory/reservations/{reservationId}/confirm", h.auth.require(h.confirmStock))
	r.Get("/inventory/alerts", h.auth.require(h.inventoryAlerts))
	r.Get("/inventory/{productId}/movements", h.auth.require(h.stockMovements))
	r.Post("/inventory/bulk", h.inventoryAdmin(h.bulkStockUpdate))
}

func (h handlers) getStock(w http.ResponseWriter, r *http.Request, _ identity) {
	result, err := h.inventory.Stock(r.Context(), chi.URLParam(r, "productId"), inventoryVariant(r))
	inventoryResponse(w, 200, result, err, "getStockFailed", "Failed to get stock information")
}

func (h handlers) updateStock(w http.ResponseWriter, r *http.Request, editor *inventory.Editor) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return
	}
	input, err := decodeStockAdjustment(raw)
	if err != nil {
		inventoryResponse(w, 400, nil, inventory.ErrAdjustment, "", "")
		return
	}
	input.ProductID = chi.URLParam(r, "productId")
	result, err := editor.Adjust(r.Context(), input)
	inventoryResponse(w, 200, result, err, "updateFailed", "Failed to update stock")
}

func (h handlers) reserveStock(w http.ResponseWriter, r *http.Request, viewer identity) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return
	}
	var input struct {
		OrderID  string        `json:"orderId"`
		Quantity stockQuantity `json:"quantity"`
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		var field *json.UnmarshalTypeError
		if errors.As(err, &field) && field.Field == "orderId" {
			inventoryResponse(w, 400, nil, inventory.ErrOrderRequired, "", "")
		} else {
			inventoryResponse(w, 400, nil, inventory.ErrInvalidQuantity, "", "")
		}
		return
	}
	result, err := h.inventory.Reserve(r.Context(), viewer.UserID, chi.URLParam(r, "productId"), inventoryVariant(r), input.OrderID, int64(input.Quantity))
	inventoryResponse(w, 201, result, err, "reserveFailed", "Failed to reserve stock")
}

func (h handlers) releaseStock(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.inventory.ResolveSession(r.Context(), viewer.Claims, chi.URLParam(r, "reservationId"), false)
	inventoryResponse(w, 204, nil, err, "releaseFailed", "Failed to release reservation")
}

func (h handlers) confirmStock(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.inventory.ResolveSession(r.Context(), viewer.Claims, chi.URLParam(r, "reservationId"), true)
	inventoryResponse(w, 204, nil, err, "confirmFailed", "Failed to confirm reservation")
}

func (h handlers) inventoryAlerts(w http.ResponseWriter, r *http.Request, _ identity) {
	var override *int64
	if values := r.URL.Query()["threshold"]; len(values) > 1 || len(values) == 1 && values[0] != "" {
		value := validation.QueryNumber(strings.Join(values, ","))
		if math.IsNaN(value) {
			inventoryResponse(w, 200, []inventory.Alert{}, nil, "", "")
			return
		}
		number := int64(min(2147483647, max(-1, math.Floor(value))))
		override = &number
	}
	result, err := h.inventory.Alerts(r.Context(), override)
	inventoryResponse(w, 200, result, err, "alertsFailed", "Failed to get low stock alerts")
}

func (h handlers) stockMovements(w http.ResponseWriter, r *http.Request, _ identity) {
	query := r.URL.Query()
	page := validation.QueryNumber(strings.Join(query["page"], ","))
	limit := validation.QueryNumber(strings.Join(query["limit"], ","))
	if math.IsNaN(page) {
		page = 1
	}
	if math.IsNaN(limit) || limit == 0 {
		limit = 20
	}
	result, err := h.inventory.Movements(r.Context(), chi.URLParam(r, "productId"),
		int(min(21474836, max(1, math.Trunc(page)))), int(min(100, max(1, math.Trunc(limit)))))
	inventoryResponse(w, 200, result, err, "movementsFailed", "Failed to get stock movements")
}

func (h handlers) bulkStockUpdate(w http.ResponseWriter, r *http.Request, editor *inventory.Editor) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	var raw []json.RawMessage
	if err := json.Unmarshal(body["adjustments"], &raw); err != nil || len(raw) == 0 {
		httpmiddleware.WriteError(w, 400, "inventory.error.adjustmentsRequired", "At least one adjustment is required")
		return
	}
	adjustments := make([]inventory.Adjustment, 0, len(raw))
	for _, record := range raw {
		input, _ := decodeStockAdjustment(record)
		adjustments = append(adjustments, input)
	}
	httpmiddleware.WriteJSON(w, 200, editor.Bulk(r.Context(), adjustments))
}

func inventoryVariant(r *http.Request) *string {
	if value := r.URL.Query().Get("variantId"); value != "" {
		return &value
	}
	return nil
}

func inventoryResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, inventory.ErrForbidden):
		httpmiddleware.WriteError(w, 403, "inventory.error.forbidden", "Admin access required to manage inventory")
	case errors.Is(err, inventory.ErrReservationOwner):
		httpmiddleware.WriteError(w, 403, "inventory.error.reservationForbidden", "You do not have permission to modify this reservation")
	case errors.Is(err, inventory.ErrStockMissing):
		httpmiddleware.WriteError(w, 404, "inventory.error.stockNotFound", "Stock record not found")
	case errors.Is(err, inventory.ErrReservationMissing):
		httpmiddleware.WriteError(w, 404, "inventory.error.reservationNotFound", "Reservation not found")
	case errors.Is(err, inventory.ErrAdjustment):
		httpmiddleware.WriteError(w, 400, "inventory.error.invalidAdjustment", "Invalid adjustment: quantity and valid type (add, remove, set) are required")
	case errors.Is(err, inventory.ErrNegative):
		httpmiddleware.WriteError(w, 400, "inventory.error.negativeQuantity", "Quantity must be non-negative")
	case errors.Is(err, inventory.ErrInvalidQuantity):
		httpmiddleware.WriteError(w, 400, "inventory.error.invalidQuantity", "Quantity must be at least 1")
	case errors.Is(err, inventory.ErrOrderRequired):
		httpmiddleware.WriteError(w, 400, "inventory.error.orderIdRequired", "Order ID is required")
	case errors.Is(err, inventory.ErrInsufficient):
		httpmiddleware.WriteError(w, 409, "inventory.error.insufficientAvailable", "Insufficient stock available")
	case errors.Is(err, inventory.ErrReserved):
		httpmiddleware.WriteError(w, 409, "inventory.error.insufficientStock", "Cannot remove: would drop below reserved quantity")
	case errors.Is(err, inventory.ErrSetReserved):
		httpmiddleware.WriteError(w, 409, "inventory.error.insufficientStockSet", "Cannot set: value is below reserved quantity")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "inventory.error."+code, message)
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
