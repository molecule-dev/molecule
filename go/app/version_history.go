package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/versionhistory"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var versionSchema = []string{
	`CREATE TABLE IF NOT EXISTS "versions" (
		"id" UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
		"version" INTEGER NOT NULL CHECK ("version" >= 1), "userId" UUID, "snapshot" TEXT NOT NULL,
		"changes" TEXT, "reason" TEXT, "createdAt" TIMESTAMPTZ NOT NULL,
		CONSTRAINT "uq_versions_resource_version" UNIQUE ("resourceType", "resourceId", "version")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_versions_created" ON "versions" ("createdAt")`,
	`CREATE INDEX IF NOT EXISTS "idx_versions_user" ON "versions" ("userId")`,
}

func (h handlers) mountVersions(r chi.Router) {
	r.Post("/{resourceType}/{resourceId}/versions", h.auth.require(h.createVersion))
	r.Get("/{resourceType}/{resourceId}/versions", h.auth.require(h.listVersions))
	r.Get("/{resourceType}/{resourceId}/versions/count", h.auth.require(h.countVersions))
	r.Get("/{resourceType}/{resourceId}/versions/{version}", h.auth.require(h.readVersionNumber))
	r.Get("/versions/{versionId}", h.auth.require(h.readVersion))
	r.Post("/versions/{versionId}/restore", h.auth.require(h.restoreVersion))
	r.Get("/versions/{versionId}/diff/{otherVersionId}", h.auth.require(h.diffVersions))
}

func (h handlers) versionOwner(w http.ResponseWriter, r *http.Request, viewer identity) *versionhistory.Resource {
	resource, err := h.versions.ForActor(viewer.UserID, h.versionHistoryAdmin).ForResource(r.Context(),
		chi.URLParam(r, "resourceType"), chi.URLParam(r, "resourceId"))
	if err != nil {
		versionResponse(w, 200, nil, err, "readFailed", "Failed to read version")
	}
	return resource
}

func (h handlers) createVersion(w http.ResponseWriter, r *http.Request, viewer identity) {
	resource := h.versionOwner(w, r, viewer)
	if resource == nil {
		return
	}
	input, ok := versionInput(w, r, true)
	if !ok {
		return
	}
	result, err := resource.Append(r.Context(), input.Snapshot, input.Reason)
	versionResponse(w, 201, result, err, "createFailed", "Failed to create version")
}

func (h handlers) listVersions(w http.ResponseWriter, r *http.Request, viewer identity) {
	resource := h.versionOwner(w, r, viewer)
	if resource == nil {
		return
	}
	limit, offset := boundedPage(r.URL.Query())
	result, err := resource.List(r.Context(), limit, offset)
	versionResponse(w, 200, result, err, "listFailed", "Failed to list versions")
}

func (h handlers) countVersions(w http.ResponseWriter, r *http.Request, viewer identity) {
	resource := h.versionOwner(w, r, viewer)
	if resource == nil {
		return
	}
	total, err := resource.Count(r.Context())
	versionResponse(w, 200, map[string]int64{"total": total}, err, "countFailed", "Failed to count versions")
}

func (h handlers) readVersionNumber(w http.ResponseWriter, r *http.Request, viewer identity) {
	resource := h.versionOwner(w, r, viewer)
	if resource == nil {
		return
	}
	number, valid := decimalPrefix(chi.URLParam(r, "version"))
	if !valid || number < 1 {
		httpmiddleware.WriteError(w, 400, "versionHistory.error.invalidVersion", "Version number must be a positive integer")
		return
	}
	result, err := resource.ByNumber(r.Context(), number)
	versionResponse(w, 200, result, err, "readFailed", "Failed to read version")
}

func (h handlers) readVersion(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.versions.ForActor(viewer.UserID, h.versionHistoryAdmin).ByID(r.Context(), chi.URLParam(r, "versionId"))
	versionResponse(w, 200, result, err, "readFailed", "Failed to read version")
}

func (h handlers) restoreVersion(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := versionInput(w, r, false)
	if !ok {
		return
	}
	result, err := h.versions.ForActor(viewer.UserID, h.versionHistoryAdmin).Restore(r.Context(), chi.URLParam(r, "versionId"), input.Reason)
	versionResponse(w, 201, result, err, "restoreFailed", "Failed to restore version")
}

func (h handlers) diffVersions(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.versions.ForActor(viewer.UserID, h.versionHistoryAdmin).Compare(r.Context(), chi.URLParam(r, "versionId"), chi.URLParam(r, "otherVersionId"))
	if errors.Is(err, versionhistory.ErrNotFound) {
		httpmiddleware.WriteError(w, 404, "versionHistory.error.diffNotFound", "One or both versions not found, or they belong to different resources")
		return
	}
	versionResponse(w, 200, result, err, "diffFailed", "Failed to diff versions")
}

func versionInput(w http.ResponseWriter, r *http.Request, snapshotRequired bool) (versionhistory.Input, bool) {
	var body map[string]json.RawMessage
	if r.Body != nil && r.Body != http.NoBody && r.ContentLength != 0 && !httpmiddleware.ParseJSON(r, w, &body) {
		return versionhistory.Input{}, false
	}
	input, issues := versionhistory.ParseInput(body, snapshotRequired)
	if len(issues) != 0 {
		details := (&validation.IssuesError{Issues: issues}).Error()
		httpmiddleware.WriteJSON(w, 400, httpmiddleware.ErrorBody{Error: details, ErrorKey: "versionHistory.error.validationFailed"})
		return versionhistory.Input{}, false
	}
	return input, true
}

func versionResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, versionhistory.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "versionHistory.error.notFound", "Version not found")
	case errors.Is(err, versionhistory.ErrInvalidSnapshot):
		httpmiddleware.WriteError(w, 400, "versionHistory.error.validationFailed", "snapshot: Invalid input")
	case errors.Is(err, versionhistory.ErrInvalidReason):
		httpmiddleware.WriteError(w, 400, "versionHistory.error.validationFailed", "reason: Invalid input")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "versionHistory.error."+code, message)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}

// decimalPrefix uses the same base-ten prefix rules as the TypeScript routes.
func decimalPrefix(input string) (int64, bool) {
	input = strings.TrimSpace(input)
	start := 0
	if strings.HasPrefix(input, "+") || strings.HasPrefix(input, "-") {
		start++
	}
	end := start
	for end < len(input) && input[end] >= '0' && input[end] <= '9' {
		end++
	}
	if end == start {
		return 0, false
	}
	number, _ := strconv.ParseInt(input[:end], 10, 64)
	return number, true
}

func boundedPage(params url.Values) (limit, offset int) {
	limitValue, _ := decimalPrefix(params.Get("limit"))
	offsetValue, _ := decimalPrefix(params.Get("offset"))
	if limitValue == 0 {
		limitValue = 20
	}
	return int(min(500, max(1, limitValue))), int(min(2147483647, max(-2147483648, offsetValue)))
}
