package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/tag"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var tagSchema = []string{
	`CREATE TABLE IF NOT EXISTS "tags" (
		"id" UUID PRIMARY KEY NOT NULL, "name" VARCHAR(100) NOT NULL, "slug" VARCHAR(120) NOT NULL UNIQUE,
		"color" VARCHAR(7), "description" TEXT, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "resource_tags" (
		"id" UUID PRIMARY KEY NOT NULL, "tagId" UUID NOT NULL REFERENCES "tags" ("id") ON DELETE CASCADE,
		"resourceType" VARCHAR(50) NOT NULL, "resourceId" UUID NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL,
		UNIQUE ("tagId", "resourceType", "resourceId")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_resource_tags_resource" ON "resource_tags" ("resourceType", "resourceId")`,
}

func (h handlers) mountTags(r chi.Router) {
	r.Get("/", h.listTags)
	r.Get("/popular", h.popularTags)
	r.Get("/{tagID}", h.getTag)
	r.Get("/{slug}/resources", h.resourcesByTag)
	r.Post("/", h.auth.require(h.createTag))
	r.Patch("/{tagID}", h.auth.require(h.updateTag))
	r.Delete("/{tagID}", h.auth.require(h.deleteTag))
}

func (h handlers) listTags(w http.ResponseWriter, r *http.Request) {
	result, err := h.tags.List(r.Context())
	tagResponse(w, 200, result, err, "listFailed", "Failed to list tags")
}

func (h handlers) getTag(w http.ResponseWriter, r *http.Request) {
	result, err := h.tags.Get(r.Context(), chi.URLParam(r, "tagID"))
	tagResponse(w, 200, result, err, "readFailed", "Failed to read tag")
}

func (h handlers) popularTags(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if supplied := r.URL.Query()["limit"]; len(supplied) == 1 {
		if value := validation.QueryNumber(supplied[0]); !math.IsNaN(value) && value != 0 {
			limit = int(min(100, max(1, math.Trunc(value))))
		}
	}
	result, err := h.tags.Popular(r.Context(), limit)
	tagResponse(w, 200, result, err, "popularFailed", "Failed to fetch popular tags")
}

func (h handlers) resourcesByTag(w http.ResponseWriter, r *http.Request) {
	result, err := h.tags.GetBySlug(r.Context(), chi.URLParam(r, "slug"), r.URL.Query().Get("resourceType"))
	tagResponse(w, 200, result, err, "getBySlugFailed", "Failed to get resources by tag")
}

func (h handlers) createTag(w http.ResponseWriter, r *http.Request, viewer identity) {
	editor, err := h.tags.Editor(r.Context(), viewer.UserID)
	if err != nil {
		tagResponse(w, 201, nil, err, "createFailed", "Failed to create tag")
		return
	}
	input, ok := tagInput(w, r)
	if !ok {
		return
	}
	result, err := editor.Create(r.Context(), input)
	tagResponse(w, 201, result, err, "createFailed", "Failed to create tag")
}

func (h handlers) updateTag(w http.ResponseWriter, r *http.Request, viewer identity) {
	editor, err := h.tags.Editor(r.Context(), viewer.UserID)
	if err != nil {
		tagResponse(w, 200, nil, err, "updateFailed", "Failed to update tag")
		return
	}
	input, ok := tagInput(w, r)
	if !ok {
		return
	}
	result, err := editor.Update(r.Context(), chi.URLParam(r, "tagID"), input)
	tagResponse(w, 200, result, err, "updateFailed", "Failed to update tag")
}

func (h handlers) deleteTag(w http.ResponseWriter, r *http.Request, viewer identity) {
	editor, err := h.tags.Editor(r.Context(), viewer.UserID)
	if err == nil {
		err = editor.Delete(r.Context(), chi.URLParam(r, "tagID"))
	}
	tagResponse(w, 204, nil, err, "deleteFailed", "Failed to delete tag")
}

func (h handlers) attachTag(w http.ResponseWriter, r *http.Request, viewer identity) {
	editor, err := h.tagOwner(r, viewer)
	if err != nil {
		tagResponse(w, 201, nil, err, "addFailed", "Failed to add tag to resource")
		return
	}
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	var id string
	if json.Unmarshal(body["tagId"], &id) != nil || id == "" {
		httpmiddleware.WriteError(w, 400, "tag.error.tagIdRequired", "tagId is required")
		return
	}
	result, created, err := editor.Attach(r.Context(), id)
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	tagResponse(w, status, result, err, "addFailed", "Failed to add tag to resource")
}

func (h handlers) detachTag(w http.ResponseWriter, r *http.Request, viewer identity) {
	editor, err := h.tagOwner(r, viewer)
	if err == nil {
		err = editor.Detach(r.Context(), chi.URLParam(r, "tagID"))
	}
	tagResponse(w, 204, nil, err, "removeFailed", "Failed to remove tag from resource")
}

func (h handlers) tagOwner(r *http.Request, viewer identity) (*tag.ResourceEditor, error) {
	return h.tags.ResourceEditor(r.Context(), tag.OwnerContext{UserID: viewer.UserID,
		ResourceType: chi.URLParam(r, "resourceType"), ResourceID: chi.URLParam(r, "resourceId")})
}

func tagInput(w http.ResponseWriter, r *http.Request) (tag.Input, bool) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return tag.Input{}, false
	}
	var input tag.Input
	if raw, present := body["name"]; present {
		err := json.Unmarshal(raw, &input.Name)
		if err != nil || input.Name == nil && r.Method != http.MethodPost {
			tagResponse(w, 400, nil, tag.ErrInvalidName, "", "")
			return tag.Input{}, false
		}
	}
	for _, field := range []struct {
		name   string
		target *tag.NullableString
	}{{"color", &input.Color}, {"description", &input.Description}} {
		if raw, present := body[field.name]; present {
			if json.Unmarshal(raw, &field.target.Value) != nil {
				tagResponse(w, 400, nil, tag.ErrInvalidValues, "", "")
				return tag.Input{}, false
			}
			field.target.Set = true
		}
	}
	return input, true
}

func tagResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, tag.ErrForbidden):
		httpmiddleware.WriteError(w, 403, "tag.error.forbidden", "Admin access required to manage tags")
	case errors.Is(err, tag.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "tag.error.notFound", "Tag not found")
	case errors.Is(err, tag.ErrAssociationNotFound):
		httpmiddleware.WriteError(w, 404, "tag.error.associationNotFound", "Tag association not found")
	case errors.Is(err, tag.ErrNameRequired):
		httpmiddleware.WriteError(w, 400, "tag.error.nameRequired", "Tag name is required")
	case errors.Is(err, tag.ErrInvalidName):
		httpmiddleware.WriteError(w, 400, "tag.error.invalidName", "Tag name is invalid")
	case errors.Is(err, tag.ErrInvalidValues):
		httpmiddleware.WriteError(w, 400, "tag.error.validationFailed", "Tag values are invalid")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "tag.error."+code, message)
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
