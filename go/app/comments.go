package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/comment"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func commentSchema(pool database.Pool) []string {
	return []string{
		`CREATE TABLE IF NOT EXISTS "comments" (
		"id" UUID PRIMARY KEY` + generatedUUIDDefault(pool) + ` NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
		"userId" UUID, "authorName" VARCHAR(120), "parentId" UUID REFERENCES "comments" ("id") ON DELETE CASCADE,
		"body" TEXT NOT NULL, "editedAt" TIMESTAMPTZ, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "idx_comments_resource_created" ON "comments" ("resourceType", "resourceId", "createdAt")`,
		`CREATE INDEX IF NOT EXISTS "idx_comments_parent" ON "comments" ("parentId")`,
		`CREATE INDEX IF NOT EXISTS "idx_comments_user" ON "comments" ("userId")`,
		`CREATE TABLE IF NOT EXISTS "comment_numbers" (
		"number" INT PRIMARY KEY NOT NULL CHECK ("number" > 0), "commentId" UUID NOT NULL UNIQUE REFERENCES "comments" ("id") ON DELETE CASCADE
	)`,
		`CREATE TABLE IF NOT EXISTS "comment_number_sequence" (
		"id" TEXT PRIMARY KEY NOT NULL, "lastNumber" INT NOT NULL DEFAULT 0 CHECK ("lastNumber" >= 0)
	)`,
		`INSERT INTO "comment_number_sequence" ("id", "lastNumber") VALUES ('comments', 0) ON CONFLICT DO NOTHING`,
	}
}

func (h handlers) mountComments(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			commentRouteResponse(w, 401, nil, comment.ErrUnauthorized, "", "")
		})
	}
	const entries = "/{resourceType}/{resourceId}/comments"
	r.Post(entries, h.createComment)
	r.Get(entries, h.listComments)
	r.Get(entries+"/count", h.countComments)
	r.Get("/comments/{commentId}", h.readComment)
	r.Put("/comments/{commentId}", require(h.updateComment))
	r.Delete("/comments/{commentId}", require(h.deleteComment))
	r.Get("/comments/{commentId}/replies", h.listCommentReplies)
}

func commentParent(w http.ResponseWriter, r *http.Request, viewer string) (resource.AccessRequest, bool) {
	kind, id := resourceReference(r)
	parent := resource.AccessRequest{ResourceType: kind, ResourceID: id, ViewerID: viewer}
	if !resourcewire.ReferenceSegment(parent.ResourceType) || !resourcewire.ReferenceSegment(parent.ResourceID) {
		httpmiddleware.WriteError(w, 400, "comment.error.missingResource", "Resource type and ID are required")
		return resource.AccessRequest{}, false
	}
	return parent, true
}

func (h handlers) createComment(w http.ResponseWriter, r *http.Request) {
	viewer, signedIn := h.auth.authenticateAndRefresh(w, r)
	if !signedIn && (!h.allowGuestComments || len(r.Header.Values("Authorization")) != 0) {
		commentRouteResponse(w, 401, nil, comment.ErrUnauthorized, "", "")
		return
	}
	subject := viewer.UserID
	if !signedIn {
		w.Header().Set("Cache-Control", "no-store")
		subject = "guest:" + ratelimit.Peer(r)
	}
	if !h.limiter.allow(w, r, "comments-create", subject, 30) {
		return
	}
	parent, ok := commentParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	input, ok := parseCommentInput(w, r, true)
	if !ok {
		return
	}
	if !signedIn && input.AuthorName == nil {
		httpmiddleware.WriteError(w, 400, "comment.error.validationFailed", "authorName: Name is required")
		return
	}
	entry, err := h.comments.Create(r.Context(), parent, input)
	commentRouteResponse(w, 201, entry, err, "createFailed", "Failed to create comment")
}

func (h handlers) listComments(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	parent, ok := commentParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	limit, offset := queryDecimalBounds(r)
	result, err := h.comments.ListPage(r.Context(), parent, comment.Pagination{
		Limit: limit, Offset: offset, Order: comment.Order(r.URL.Query().Get("order")),
	})
	commentRouteResponse(w, 200, result, err, "listFailed", "Failed to list comments")
}

func (h handlers) countComments(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	parent, ok := commentParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	count, err := h.comments.Count(r.Context(), parent)
	commentRouteResponse(w, 200, object{"count": count}, err, "countFailed", "Failed to count comments")
}

func (h handlers) listCommentReplies(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	w.Header().Set("Cache-Control", "no-store")
	limit, offset := queryDecimalBounds(r)
	result, err := h.comments.RepliesPage(r.Context(), viewer.UserID, chi.URLParam(r, "commentId"), comment.Pagination{
		Limit: limit, Offset: offset, Order: comment.Order(r.URL.Query().Get("order")),
	})
	commentRouteResponse(w, 200, result, err, "repliesFailed", "Failed to list replies")
}

func (h handlers) readComment(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	w.Header().Set("Cache-Control", "no-store")
	result, err := h.comments.Read(r.Context(), viewer.UserID, chi.URLParam(r, "commentId"))
	commentRouteResponse(w, 200, result, err, "readFailed", "Failed to read comment")
}

func (h handlers) updateComment(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := parseCommentInput(w, r, false)
	if !ok {
		return
	}
	result, err := h.comments.Update(r.Context(), viewer.UserID, chi.URLParam(r, "commentId"), input.Body)
	commentRouteResponse(w, 200, result, err, "updateFailed", "Failed to update comment")
}

func (h handlers) deleteComment(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.comments.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "commentId"))
	commentRouteResponse(w, 204, nil, err, "deleteFailed", "Failed to delete comment")
}

func parseCommentInput(w http.ResponseWriter, r *http.Request, create bool) (comment.Create, bool) {
	return parseResourceBody(w, r, "comment.error.validationFailed", func(raw json.RawMessage) (comment.Create, []validation.Issue) {
		return comment.DecodeWrite(raw, create)
	})
}

func commentRouteResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, comment.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "resource.error.notFound", "Not found.")
	case errors.Is(err, comment.ErrUnauthorized):
		httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
	case errors.Is(err, comment.ErrInput):
		httpmiddleware.WriteError(w, 400, "comment.error.validationFailed", "Invalid comment details")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "comment.error."+code, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
