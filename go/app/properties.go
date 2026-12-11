package app

import (
	"context"
	"errors"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/property"
)

var propertySchema = []string{
	`CREATE TABLE IF NOT EXISTS "properties" (
		"id" UUID PRIMARY KEY NOT NULL, "ownerId" TEXT, "name" VARCHAR(255) NOT NULL, "slug" VARCHAR(255) NOT NULL UNIQUE,
		"description" TEXT, "type" VARCHAR(20) NOT NULL DEFAULT 'apartment', "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
		"addressLine1" VARCHAR(255) NOT NULL, "addressLine2" VARCHAR(255), "city" VARCHAR(120) NOT NULL,
		"region" VARCHAR(120), "postalCode" VARCHAR(32), "countryCode" VARCHAR(2) NOT NULL,
		"latitude" DOUBLE PRECISION CHECK ("latitude" BETWEEN -90 AND 90), "longitude" DOUBLE PRECISION CHECK ("longitude" BETWEEN -180 AND 180),
		"unitCount" INTEGER NOT NULL DEFAULT 0 CHECK ("unitCount" >= 0), "coverImageUrl" TEXT,
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "deletedAt" TIMESTAMPTZ
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_properties_status" ON "properties" ("status") WHERE "deletedAt" IS NULL`,
	`CREATE INDEX IF NOT EXISTS "idx_properties_type" ON "properties" ("type") WHERE "deletedAt" IS NULL`,
	`CREATE INDEX IF NOT EXISTS "idx_properties_city" ON "properties" ("city") WHERE "deletedAt" IS NULL`,
	`CREATE TABLE IF NOT EXISTS "property_units" (
		"id" UUID PRIMARY KEY NOT NULL, "propertyId" UUID NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,
		"name" VARCHAR(120) NOT NULL, "description" TEXT, "floor" INTEGER, "bedrooms" INTEGER CHECK ("bedrooms" >= 0),
		"bathrooms" INTEGER CHECK ("bathrooms" >= 0), "maxOccupancy" INTEGER CHECK ("maxOccupancy" >= 0),
		"areaSquareMetres" DOUBLE PRECISION CHECK ("areaSquareMetres" >= 0), "isAvailable" BOOLEAN NOT NULL DEFAULT TRUE,
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_property_units_propertyId" ON "property_units" ("propertyId")`,
	`CREATE TABLE IF NOT EXISTS "property_photos" (
		"id" UUID PRIMARY KEY NOT NULL, "propertyId" UUID NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,
		"url" TEXT NOT NULL, "caption" TEXT, "position" INTEGER NOT NULL DEFAULT 0,
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_property_photos_propertyId" ON "property_photos" ("propertyId")`,
	`CREATE TABLE IF NOT EXISTS "property_amenities" (
		"id" UUID PRIMARY KEY NOT NULL, "propertyId" UUID NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,
		"code" VARCHAR(64) NOT NULL, "label" VARCHAR(160) NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE ("propertyId", "code")
	)`,
}

func migratePropertyOwners(ctx context.Context, tx database.Transaction) error {
	columns, err := schemaColumns(ctx, tx, "properties", `SELECT * FROM "properties" LIMIT 0`)
	if err != nil {
		return err
	}
	if !slices.Contains(columns, "ownerId") {
		if _, err := tx.Exec(ctx, `ALTER TABLE "properties" ADD COLUMN "ownerId" TEXT`); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `CREATE INDEX IF NOT EXISTS "idx_properties_ownerId" ON "properties" ("ownerId")`)
	return err
}

func (h handlers) mountProperties(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "property.error.unauthorized", "Unauthorized")
		})
	}
	r.Get("/properties", h.listProperties)
	r.Get("/properties/{id}", h.readProperty)
	r.Post("/properties", require(h.createProperty))
	r.Patch("/properties/{id}", require(h.updateProperty))
	r.Delete("/properties/{id}", require(h.deleteProperty))
	r.Get("/properties/{id}/units", propertyDetails(h.auth, h.properties.Units, "listUnitsFailed", "Failed to list property units"))
	r.Get("/properties/{id}/photos", propertyDetails(h.auth, h.properties.Photos, "listPhotosFailed", "Failed to list property photos"))
	r.Get("/properties/{id}/amenities", propertyDetails(h.auth, h.properties.Amenities, "listAmenitiesFailed", "Failed to list property amenities"))
	r.Post("/properties/{id}/units", require(createPropertyDetail(h.properties.CreateUnit, "createUnitFailed", "Failed to create property unit")))
	r.Post("/properties/{id}/photos", require(createPropertyDetail(h.properties.CreatePhoto, "createPhotoFailed", "Failed to create property photo")))
	r.Post("/properties/{id}/amenities", require(createPropertyDetail(h.properties.CreateAmenity, "createAmenityFailed", "Failed to create property amenity")))
}

func (h handlers) listProperties(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	w.Header().Set("Cache-Control", "no-store")
	params := r.URL.Query()
	page, _ := decimalPrefix(params.Get("page"))
	perPage, _ := decimalPrefix(params.Get("perPage"))
	result, err := h.properties.List(r.Context(), viewer.UserID, property.Query{Page: page, PerPage: perPage, Status: params.Get("status"),
		Type: params.Get("type"), City: params.Get("city")})
	propertyResponse(w, http.StatusOK, result, err, "listFailed", "Failed to list properties")
}

func (h handlers) readProperty(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	w.Header().Set("Cache-Control", "no-store")
	result, err := h.properties.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	propertyResponse(w, http.StatusOK, result, err, "readFailed", "Failed to read property")
}

func (h handlers) createProperty(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input property.Input
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.properties.Create(r.Context(), viewer.UserID, input)
	propertyResponse(w, http.StatusCreated, result, err, "createFailed", "Failed to create property")
}

func (h handlers) updateProperty(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input property.Input
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.properties.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	propertyResponse(w, http.StatusOK, result, err, "updateFailed", "Failed to update property")
}

func (h handlers) deleteProperty(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.properties.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	propertyResponse(w, http.StatusNoContent, nil, err, "deleteFailed", "Failed to delete property")
}

func propertyDetails[T any](auth sessions, list func(context.Context, string, string) ([]T, error), key, message string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		viewer, _ := auth.authenticate(r)
		w.Header().Set("Cache-Control", "no-store")
		result, err := list(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
		propertyResponse(w, http.StatusOK, result, err, key, message)
	}
}

func createPropertyDetail[Input, Child any](create func(context.Context, string, string, Input) (Child, error), key, message string) authenticatedHandler {
	return func(w http.ResponseWriter, r *http.Request, viewer identity) {
		var input Input
		if !httpmiddleware.ParseJSON(r, w, &input) {
			return
		}
		result, err := create(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
		propertyResponse(w, http.StatusCreated, result, err, key, message)
	}
}

func propertyResponse(w http.ResponseWriter, status int, value any, err error, key, message string) {
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, property.ErrNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "property.error.notFound", "Property not found")
	case errors.Is(err, property.ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "property.error.forbidden", "You do not have access to this property")
	case errors.Is(err, property.ErrNameRequired):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "property.error.nameRequired", "Property name is required")
	case errors.Is(err, property.ErrAddressRequired):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "property.error.addressRequired", "Address line 1, city, and country code are required")
	case errors.Is(err, property.ErrInvalidName):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "property.error.invalidName", "Property name is invalid")
	case errors.Is(err, property.ErrInvalidFields):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "property.error.invalidFields", "Invalid property fields")
	case errors.Is(err, property.ErrUnitName):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "property.error.unitNameRequired", "Unit name is required")
	case errors.Is(err, property.ErrPhotoURL):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "property.error.photoUrlRequired", "Photo URL is required")
	case errors.Is(err, property.ErrAmenityFields):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "property.error.amenityFieldsRequired", "Amenity code and label are required")
	case errors.Is(err, property.ErrAmenityExists):
		httpmiddleware.WriteError(w, http.StatusConflict, "property.error.amenityExists", "This amenity already exists for this property")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "property.error."+key, message)
	}
}
