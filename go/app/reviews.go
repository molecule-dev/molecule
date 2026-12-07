package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/review"
)

var reviewSchema = []string{
	`CREATE TABLE IF NOT EXISTS "reviews" (
		"id" UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
		"userId" UUID NOT NULL, "rating" INTEGER NOT NULL CHECK ("rating" BETWEEN 1 AND 5),
		"title" VARCHAR(200) NOT NULL, "body" TEXT NOT NULL, "helpful" INTEGER NOT NULL DEFAULT 0 CHECK ("helpful" >= 0),
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		UNIQUE ("resourceType", "resourceId", "userId")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_reviews_user" ON "reviews" ("userId")`,
	`CREATE INDEX IF NOT EXISTS "idx_reviews_rating" ON "reviews" ("resourceType", "resourceId", "rating")`,
	`CREATE TABLE IF NOT EXISTS "review_helpful" (
		"reviewId" UUID NOT NULL REFERENCES "reviews" ("id") ON DELETE CASCADE,
		"userId" UUID NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL,
		PRIMARY KEY ("reviewId", "userId")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_review_helpful_user" ON "review_helpful" ("userId")`,
}

func (h handlers) mountReviews(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			reviewResponse(w, 401, nil, review.ErrUnauthorized, "", "")
		})
	}
	const parent = "/{resourceType}/{resourceId}/reviews"
	const entry = "/reviews/{reviewId}"
	r.Post(parent, require(h.createReview))
	r.Get(parent, h.listReviews)
	r.Get(parent+"/rating", h.reviewRating)
	r.Get(entry, h.readReview)
	r.Put(entry, require(h.updateReview))
	r.Delete(entry, require(h.deleteReview))
	r.Post(entry+"/helpful", require(h.markReviewHelpful))
}

func reviewParent(w http.ResponseWriter, r *http.Request, viewer string) (resource.AccessRequest, bool) {
	parent := resource.AccessRequest{ResourceType: chi.URLParam(r, "resourceType"), ResourceID: chi.URLParam(r, "resourceId"), ViewerID: viewer}
	if !resourcewire.ReferenceSegment(parent.ResourceType) || !resourcewire.ReferenceSegment(parent.ResourceID) {
		httpmiddleware.WriteError(w, 400, "review.error.missingResource", "Resource type and ID are required")
		return resource.AccessRequest{}, false
	}
	return parent, true
}

func (h handlers) createReview(w http.ResponseWriter, r *http.Request, viewer identity) {
	parent, ok := reviewParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	input, ok := reviewInput(w, r, true)
	if !ok {
		return
	}
	result, err := h.reviews.Create(r.Context(), parent, input)
	reviewResponse(w, 201, result, err, "createFailed", "Failed to create review")
}

func (h handlers) listReviews(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	parent, ok := reviewParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	limit, offset := queryLimitOffset(r)
	params := r.URL.Query()
	w.Header().Set("Cache-Control", "no-store")
	result, err := h.reviews.List(r.Context(), parent, review.Query{Limit: limit, Offset: offset, SortBy: params.Get("sortBy"), Direction: params.Get("sortDirection")})
	reviewResponse(w, 200, result, err, "listFailed", "Failed to list reviews")
}

func (h handlers) reviewRating(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	parent, ok := reviewParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	result, err := h.reviews.Rating(r.Context(), parent)
	reviewResponse(w, 200, result, err, "ratingFailed", "Failed to get rating statistics")
}

func (h handlers) readReview(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	w.Header().Set("Cache-Control", "no-store")
	result, err := h.reviews.Read(r.Context(), viewer.UserID, chi.URLParam(r, "reviewId"))
	reviewResponse(w, 200, result, err, "readFailed", "Failed to read review")
}

func (h handlers) updateReview(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := reviewInput(w, r, false)
	if !ok {
		return
	}
	result, err := h.reviews.Update(r.Context(), viewer.UserID, chi.URLParam(r, "reviewId"), input)
	reviewResponse(w, 200, result, err, "updateFailed", "Failed to update review")
}

func (h handlers) deleteReview(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.reviews.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "reviewId"))
	reviewResponse(w, 204, nil, err, "deleteFailed", "Failed to delete review")
}

func (h handlers) markReviewHelpful(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.reviews.MarkHelpful(r.Context(), viewer.UserID, chi.URLParam(r, "reviewId"))
	reviewResponse(w, 204, nil, err, "helpfulFailed", "Failed to mark review as helpful")
}

func reviewInput(w http.ResponseWriter, r *http.Request, required bool) (review.Input, bool) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return review.Input{}, false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		httpmiddleware.WriteError(w, 400, "review.error.validationFailed", ": Invalid input: expected object")
		return review.Input{}, false
	}
	var reasons []string
	var out review.Input
	if value := fields["rating"]; value != nil {
		var n float64
		if bytes.Equal(value, []byte("null")) || json.Unmarshal(value, &n) != nil {
			reasons = append(reasons, "rating: Invalid input: expected number")
		} else if n < 1 || n > 5 || n != math.Trunc(n) {
			reasons = append(reasons, "rating: Expected an integer between 1 and 5")
		} else {
			rating := int(n)
			out.Rating = &rating
		}
	} else if required {
		reasons = append(reasons, "rating: Invalid input: expected number, received undefined")
	}
	for _, field := range []struct {
		name   string
		target **string
	}{{"title", &out.Title}, {"body", &out.Body}} {
		name := field.name
		value := fields[name]
		if value == nil && !required {
			continue
		}
		var text string
		switch {
		case value == nil:
			reasons = append(reasons, name+": Invalid input: expected string, received undefined")
		case bytes.Equal(value, []byte("null")) || json.Unmarshal(value, &text) != nil:
			reasons = append(reasons, name+": Invalid input: expected string")
		default:
			*field.target = &text
		}
	}
	if len(reasons) != 0 {
		httpmiddleware.WriteError(w, 400, "review.error.validationFailed", strings.Join(reasons, ", "))
		return review.Input{}, false
	}
	return out, true
}

func reviewResponse(w http.ResponseWriter, status int, value any, err error, code, message string) {
	switch {
	case errors.Is(err, review.ErrInput):
		httpmiddleware.WriteError(w, 400, "review.error.validationFailed", "Rating, title or body is invalid")
	case errors.Is(err, review.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "resource.error.notFound", "Not found.")
	case errors.Is(err, review.ErrUnauthorized):
		httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "review.error."+code, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, value)
	}
}
