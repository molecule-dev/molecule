package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/product"
)

var productSchema = []string{
	`CREATE TABLE IF NOT EXISTS "products" (
		"id" UUID PRIMARY KEY NOT NULL, "name" VARCHAR(255) NOT NULL, "slug" VARCHAR(255) NOT NULL UNIQUE,
		"description" TEXT, "price" BIGINT NOT NULL DEFAULT 0 CHECK ("price" >= 0), "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
		"status" VARCHAR(20) NOT NULL DEFAULT 'draft', "imageUrl" TEXT, "sku" VARCHAR(100),
		"inventory" INTEGER CHECK ("inventory" >= 0), "createdAt" TIMESTAMPTZ NOT NULL,
		"updatedAt" TIMESTAMPTZ NOT NULL, "deletedAt" TIMESTAMPTZ
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_products_status" ON "products" ("status") WHERE "deletedAt" IS NULL`,
	`CREATE INDEX IF NOT EXISTS "idx_products_sku" ON "products" ("sku") WHERE "sku" IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS "product_variants" (
		"id" UUID PRIMARY KEY NOT NULL, "productId" UUID NOT NULL REFERENCES "products" ("id") ON DELETE CASCADE,
		"name" VARCHAR(255) NOT NULL, "sku" VARCHAR(100), "price" BIGINT CHECK ("price" >= 0),
		"inventory" INTEGER CHECK ("inventory" >= 0), "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_product_variants_productId" ON "product_variants" ("productId")`,
}

type productEditor func(http.ResponseWriter, *http.Request, *product.Editor)

func (h handlers) productAdmin(next productEditor) http.HandlerFunc {
	return h.auth.require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
		editor, err := h.products.SessionEditor(r.Context(), viewer.Claims)
		if err != nil {
			productResponse(w, 403, nil, err, "", "")
			return
		}
		next(w, r, editor)
	})
}

func (h handlers) mountProducts(r chi.Router) {
	r.Get("/products", h.listProducts)
	r.Get("/products/{id}", h.readProduct)
	r.Get("/products/{id}/variants", h.listVariants)
	r.Post("/products", h.productAdmin(h.createProduct))
	r.Patch("/products/{id}", h.productAdmin(h.updateProduct))
	r.Delete("/products/{id}", h.productAdmin(h.deleteProduct))
	r.Post("/products/{id}/variants", h.productAdmin(h.createVariant))
}

func (h handlers) listProducts(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	page, _ := decimalPrefix(query.Get("page"))
	perPage, _ := decimalPrefix(query.Get("perPage"))
	if perPage == 0 {
		perPage = 20
	}
	result, err := h.products.List(r.Context(), int(min(21474836, max(1, page))), int(min(100, max(1, perPage))), query.Get("status"))
	productResponse(w, 200, result, err, "listFailed", "Failed to list products")
}

func (h handlers) readProduct(w http.ResponseWriter, r *http.Request) {
	result, err := h.products.Get(r.Context(), chi.URLParam(r, "id"))
	productResponse(w, 200, result, err, "readFailed", "Failed to read product")
}

func (h handlers) listVariants(w http.ResponseWriter, r *http.Request) {
	result, err := h.products.Variants(r.Context(), chi.URLParam(r, "id"))
	productResponse(w, 200, result, err, "listVariantsFailed", "Failed to list product variants")
}

func (h handlers) createProduct(w http.ResponseWriter, r *http.Request, editor *product.Editor) {
	var input product.Input
	if !decodeProductInput(w, r, &input) {
		return
	}
	result, err := editor.Create(r.Context(), input)
	productResponse(w, 201, result, err, "createFailed", "Failed to create product")
}

func (h handlers) updateProduct(w http.ResponseWriter, r *http.Request, editor *product.Editor) {
	var input product.Input
	if !decodeProductInput(w, r, &input) {
		return
	}
	result, err := editor.Update(r.Context(), chi.URLParam(r, "id"), input)
	productResponse(w, 200, result, err, "updateFailed", "Failed to update product")
}

func (h handlers) deleteProduct(w http.ResponseWriter, r *http.Request, editor *product.Editor) {
	err := editor.Delete(r.Context(), chi.URLParam(r, "id"))
	productResponse(w, 204, nil, err, "deleteFailed", "Failed to delete product")
}

func (h handlers) createVariant(w http.ResponseWriter, r *http.Request, editor *product.Editor) {
	var input product.VariantInput
	if !decodeProductInput(w, r, &input) {
		return
	}
	result, err := editor.CreateVariant(r.Context(), chi.URLParam(r, "id"), input)
	productResponse(w, 201, result, err, "createVariantFailed", "Failed to create product variant")
}

func decodeProductInput(w http.ResponseWriter, r *http.Request, input any) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return false
	}
	if err := json.Unmarshal(raw, input); err != nil {
		var field *json.UnmarshalTypeError
		if errors.As(err, &field) && field.Field == "price" {
			productResponse(w, 400, nil, product.ErrInvalidPrice, "", "")
		} else {
			productResponse(w, 400, nil, product.ErrInvalidFields, "", "")
		}
		return false
	}
	return true
}

func productResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, product.ErrForbidden):
		httpmiddleware.WriteError(w, 403, "product.error.forbidden", "Admin access required to manage products")
	case errors.Is(err, product.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "product.error.notFound", "Product not found")
	case errors.Is(err, product.ErrNameRequired):
		httpmiddleware.WriteError(w, 400, "product.error.nameRequired", "Product name is required")
	case errors.Is(err, product.ErrVariantNameRequired):
		httpmiddleware.WriteError(w, 400, "product.error.variantNameRequired", "Variant name is required")
	case errors.Is(err, product.ErrInvalidName):
		httpmiddleware.WriteError(w, 400, "product.error.invalidName", "Product name is invalid")
	case errors.Is(err, product.ErrInvalidPrice):
		httpmiddleware.WriteError(w, 400, "product.error.invalidPrice", "A valid price is required")
	case errors.Is(err, product.ErrInvalidFields):
		httpmiddleware.WriteError(w, 400, "product.error.validationFailed", "Product fields are invalid")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "product.error."+code, message)
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
