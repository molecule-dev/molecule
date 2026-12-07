package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/template"
)

var templateSchema = []string{
	`CREATE TABLE IF NOT EXISTS "resource-templates" (
		"id" UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "slug" VARCHAR(255) NOT NULL,
		"name" VARCHAR(255) NOT NULL, "description" TEXT, "snapshot" JSONB NOT NULL,
		"variables" JSONB NOT NULL DEFAULT '[]', "tags" JSONB NOT NULL DEFAULT '[]',
		"version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" >= 1), "isPublic" BOOLEAN NOT NULL DEFAULT FALSE,
		"createdBy" UUID, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE ("resourceType", "slug")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_resource_templates_creator" ON "resource-templates" ("createdBy")`,
	`CREATE INDEX IF NOT EXISTS "idx_resource_templates_public" ON "resource-templates" ("isPublic")`,
	`CREATE TABLE IF NOT EXISTS "` + template.LockTable + `" ("slot" INTEGER PRIMARY KEY NOT NULL)`,
	resourceLockSeed(template.LockTable),
}

func (h handlers) mountTemplates(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Post("/resource-templates", require(h.createTemplate))
	r.Get("/resource-templates", require(h.listTemplates))
	r.Get("/resource-templates/{id}", require(h.readTemplate))
	r.Patch("/resource-templates/{id}", require(h.updateTemplate))
	r.Delete("/resource-templates/{id}", require(h.deleteTemplate))
	r.Post("/resource-templates/{id}/instantiate", require(h.instantiateTemplate))
}

func parseTemplate(w http.ResponseWriter, r *http.Request, target any, nonNull ...string) bool {
	var fields map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &fields) {
		return false
	}
	for _, name := range nonNull {
		if bytes.Equal(bytes.TrimSpace(fields[name]), []byte("null")) {
			httpmiddleware.WriteError(w, http.StatusBadRequest, "template.error.validationFailed", name+": Invalid input")
			return false
		}
	}
	data, _ := json.Marshal(fields)
	if err := json.Unmarshal(data, target); err != nil {
		message := "Invalid input"
		var failure *json.UnmarshalTypeError
		if errors.As(err, &failure) && failure.Field != "" {
			message = failure.Field + ": " + message
		}
		httpmiddleware.WriteError(w, http.StatusBadRequest, "template.error.validationFailed", message)
		return false
	}
	return true
}

func (h handlers) createTemplate(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input template.CreateInput
	if !parseTemplate(w, r, &input, "variables", "tags", "isPublic") {
		return
	}
	value, err := h.templates.Create(r.Context(), viewer.UserID, input)
	templateResponse(w, 201, value, err, "createFailed", "Failed to create template")
}

func (h handlers) listTemplates(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	limit, _ := decimalPrefix(params.Get("limit"))
	offset, _ := decimalPrefix(params.Get("offset"))
	tags := params["tags"]
	if len(tags) == 1 {
		tags = nil
		for part := range strings.SplitSeq(params.Get("tags"), ",") {
			if part = strings.TrimSpace(part); part != "" {
				tags = append(tags, part)
			}
		}
	}
	publicOnly := params.Get("publicOnly")
	query := template.Query{ViewerID: viewer.UserID, ResourceType: params.Get("resourceType"), CreatedBy: params.Get("createdBy"),
		PublicOnly: publicOnly == "1" || publicOnly == "true", Tags: tags, Limit: limit, Offset: offset}
	value, err := h.templates.List(r.Context(), query)
	templateResponse(w, 200, value, err, "listFailed", "Failed to list templates")
}

func (h handlers) readTemplate(w http.ResponseWriter, r *http.Request, viewer identity) {
	value, err := h.templates.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	templateResponse(w, 200, value, err, "readFailed", "Failed to read template")
}

func (h handlers) updateTemplate(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input template.UpdateInput
	if !parseTemplate(w, r, &input, "variables", "tags", "isPublic") {
		return
	}
	value, err := h.templates.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	templateResponse(w, 200, value, err, "updateFailed", "Failed to update template")
}

func (h handlers) deleteTemplate(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.templates.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	templateResponse(w, 204, nil, err, "deleteFailed", "Failed to delete template")
}

func (h handlers) instantiateTemplate(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		Variables template.Values `json:"variables"`
	}
	if r.ContentLength != 0 && !parseTemplate(w, r, &input, "variables") {
		return
	}
	value, err := h.templates.Instantiate(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input.Variables)
	templateResponse(w, 200, value, err, "instantiateFailed", "Failed to instantiate template")
}

func templateResponse(w http.ResponseWriter, status int, value any, err error, key, message string) {
	var invalid *template.InvalidInput
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.As(err, &invalid):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "template.error.validationFailed", invalid.Error())
	case errors.Is(err, template.ErrNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "template.error.notFound", "Template not found")
	case errors.Is(err, template.ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "template.error.forbidden", "You do not have permission to modify this template")
	case errors.Is(err, template.ErrConflict):
		httpmiddleware.WriteError(w, http.StatusConflict, "template.error.conflict", "Template with that slug already exists")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "template.error."+key, message)
	}
}
