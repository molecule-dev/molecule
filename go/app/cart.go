package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"

	"github.com/go-chi/chi/v5"
	"golang.org/x/text/currency"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/cart"
	"github.com/molecule-dev/molecule/go/resources/product"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func cartSchema(pool database.Pool) []string {
	idDefault := generatedUUIDDefault(pool)
	return []string{
		`CREATE TABLE IF NOT EXISTS "carts" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "userId" TEXT NOT NULL CHECK (length("userId") > 0),
		"coupon" JSONB, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "carts_userId_idx" ON "carts" ("userId")`,
		`CREATE TABLE IF NOT EXISTS "cart_items" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "cartId" UUID NOT NULL REFERENCES "carts" ("id") ON DELETE CASCADE,
		"productId" TEXT NOT NULL, "variantId" TEXT, "name" TEXT NOT NULL, "price" NUMERIC(10,2) NOT NULL CHECK ("price" >= 0),
		"quantity" INTEGER NOT NULL DEFAULT 1 CHECK ("quantity" >= 1), "image" TEXT, "metadata" JSONB,
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "cart_items_cartId_idx" ON "cart_items" ("cartId", "createdAt")`,
		`CREATE TABLE IF NOT EXISTS "coupons" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "code" TEXT NOT NULL UNIQUE CHECK (length("code") > 0),
		"type" TEXT NOT NULL CHECK ("type" IN ('percentage','fixed')),
		"value" NUMERIC(12,2) NOT NULL CHECK ("value" >= 0), "active" BOOLEAN NOT NULL DEFAULT TRUE
	)`,
		`CREATE TABLE IF NOT EXISTS "` + cart.LockTable + `" ("slot" INTEGER PRIMARY KEY NOT NULL)`,
		resourceLockSeed(cart.LockTable),
	}
}

func catalogCartPricing(code string) (cart.PriceResolver, error) {
	if code == "" {
		code = "USD"
	}
	kind, err := currency.ParseISO(code)
	if err != nil {
		return nil, fmt.Errorf("app: invalid cart currency")
	}
	scale, _ := currency.Standard.Rounding(kind)
	if scale < 0 || scale > 2 {
		return nil, fmt.Errorf("app: cart database supports currencies with up to two fractional digits")
	}
	code = kind.String()
	factor := int64(1)
	for range 2 - scale {
		factor *= 10
	}
	return func(ctx context.Context, store database.DataStore, productID string, variantID *string) (cart.Quote, error) {
		item, variant, err := product.PurchaseItem(ctx, store, productID, variantID)
		if errors.Is(err, product.ErrNotFound) {
			return cart.Quote{}, cart.ErrProductMissing
		}
		if err != nil {
			return cart.Quote{}, err
		}
		if item.Currency != code {
			return cart.Quote{}, cart.ErrInvalidPrice
		}
		name, price := item.Name, item.Price
		if variant != nil {
			name += " — " + variant.Name
			if variant.Price != nil {
				price = *variant.Price
			}
		}
		if price < 0 || price > 9_999_999_999/factor {
			return cart.Quote{}, cart.ErrInvalidPrice
		}
		return cart.Quote{Name: name, PriceCents: price * factor, Image: item.ImageURL}, nil
	}, nil
}

func (h handlers) mountCart(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Get("/cart", require(h.getCart))
	r.Get("/cart/summary", require(h.getCartSummary))
	r.Post("/cart/items", require(h.addCartItem))
	r.Put("/cart/items/{itemId}", require(h.updateCartQuantity))
	r.Delete("/cart/items/{itemId}", require(h.removeCartItem))
	r.Delete("/cart", require(h.clearCart))
	r.Post("/cart/coupon", require(h.applyCartCoupon))
	r.Delete("/cart/coupon", require(h.removeCartCoupon))
}

func (h handlers) getCart(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.carts.Get(r.Context(), viewer.UserID)
	cartResponse(w, 200, result, err, "getFailed", "Failed to get cart")
}

func (h handlers) getCartSummary(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.carts.Summary(r.Context(), viewer.UserID)
	cartResponse(w, 200, result, err, "summaryFailed", "Failed to get cart summary")
}

func (h handlers) addCartItem(w http.ResponseWriter, r *http.Request, viewer identity) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	input := cart.AddInput{Metadata: body["metadata"]}
	variant := body["variantId"]
	quantity := body["quantity"]
	metadataType := validation.JSONType(input.Metadata)
	quantityType := validation.JSONType(quantity)
	priceType := validation.JSONType(body["price"])
	nameType := validation.JSONType(body["name"])
	imageType := validation.JSONType(body["image"])
	var nameHint string
	if priceType == "null" || nameType != "undefined" && (json.Unmarshal(body["name"], &nameHint) != nil || nameHint == "") ||
		imageType != "undefined" && imageType != "null" && imageType != "string" {
		httpmiddleware.WriteError(w, 400, "cart.error.itemRequired", "productId, name, price, and quantity are required")
		return
	}
	if json.Unmarshal(body["productId"], &input.ProductID) != nil || input.ProductID == "" ||
		len(variant) > 0 && json.Unmarshal(variant, &input.VariantID) != nil ||
		metadataType != "undefined" && metadataType != "null" && metadataType != "object" ||
		quantityType == "undefined" || quantityType == "null" {
		cartResponse(w, 400, nil, cart.ErrItemRequired, "", "")
		return
	}
	if priceType != "undefined" {
		var hint float64
		if priceType != "number" || json.Unmarshal(body["price"], &hint) != nil || hint < 0 || hint > 99_999_999.99 {
			httpmiddleware.WriteError(w, 400, "cart.error.invalidPrice", "Price must be a non-negative number")
			return
		}
	}
	number, err := cartQuantity(quantity)
	if err != nil {
		cartResponse(w, 400, nil, err, "", "")
		return
	}
	input.Quantity = &number
	result, err := h.carts.Add(r.Context(), viewer.UserID, input)
	cartResponse(w, 201, result, err, "addItemFailed", "Failed to add item to cart")
}

func (h handlers) updateCartQuantity(w http.ResponseWriter, r *http.Request, viewer identity) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	quantity, err := cartQuantity(body["quantity"])
	if err != nil {
		cartResponse(w, 400, nil, err, "", "")
		return
	}
	result, err := h.carts.UpdateQuantity(r.Context(), viewer.UserID, chi.URLParam(r, "itemId"), quantity)
	cartResponse(w, 200, result, err, "updateFailed", "Failed to update cart item")
}

func cartQuantity(raw json.RawMessage) (int64, error) {
	var value float64
	if validation.JSONType(raw) != "number" || json.Unmarshal(raw, &value) != nil {
		return 0, cart.ErrInvalidQuantity
	}
	quantity, issues := validation.BoundedInteger("quantity", value, validation.IntegerBounds{Min: 1, Max: math.MaxInt32})
	if len(issues) != 0 {
		return 0, cart.ErrInvalidQuantity
	}
	return int64(quantity), nil
}

func (h handlers) removeCartItem(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.carts.RemoveItem(r.Context(), viewer.UserID, chi.URLParam(r, "itemId"))
	cartResponse(w, 200, result, err, "removeItemFailed", "Failed to remove cart item")
}

func (h handlers) clearCart(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.carts.Clear(r.Context(), viewer.UserID)
	cartResponse(w, 204, nil, err, "clearFailed", "Failed to clear cart")
}

func (h handlers) applyCartCoupon(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, err := h.limiter.provider.Consume(r.Context(), "resource:cart:coupon:actor:"+viewer.UserID, 1, ratelimit.Override{})
	if err != nil {
		httpmiddleware.WriteError(w, http.StatusServiceUnavailable, "config.notConfigured", "Cart coupon redemption is temporarily unavailable")
		return
	}
	if !writeResourceRateLimit(w, limit) {
		return
	}
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	var code string
	if err := json.Unmarshal(body["code"], &code); err != nil {
		cartResponse(w, 400, nil, cart.ErrCouponRequired, "", "")
		return
	}
	result, err := h.carts.ApplyCoupon(r.Context(), viewer.UserID, code)
	cartResponse(w, 200, result, err, "applyCouponFailed", "Failed to apply coupon")
}

func (h handlers) removeCartCoupon(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.carts.RemoveCoupon(r.Context(), viewer.UserID)
	cartResponse(w, 200, result, err, "removeCouponFailed", "Failed to remove coupon")
}

func cartResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, cart.ErrCartNotFound):
		httpmiddleware.WriteError(w, 404, "cart.error.notFound", "Cart not found")
	case errors.Is(err, cart.ErrItemNotFound):
		httpmiddleware.WriteError(w, 404, "cart.error.itemNotFound", "Cart item not found")
	case errors.Is(err, cart.ErrProductMissing):
		httpmiddleware.WriteError(w, 404, "cart.error.productNotFound", "Product or variant is unavailable")
	case errors.Is(err, cart.ErrItemRequired):
		httpmiddleware.WriteError(w, 400, "cart.error.itemRequired", "productId and quantity are required")
	case errors.Is(err, cart.ErrInvalidQuantity):
		httpmiddleware.WriteError(w, 400, "cart.error.invalidQuantity", "Quantity must be an integer of at least 1")
	case errors.Is(err, cart.ErrInvalidPrice):
		httpmiddleware.WriteError(w, 400, "cart.error.invalidPrice", "A valid price is required")
	case errors.Is(err, cart.ErrCouponRequired):
		httpmiddleware.WriteError(w, 400, "cart.error.couponCodeRequired", "Coupon code is required")
	case errors.Is(err, cart.ErrCouponMissing):
		httpmiddleware.WriteError(w, 404, "cart.error.couponNotFound", "Coupon not found or inactive")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "cart.error."+code, message)
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
