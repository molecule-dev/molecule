package app

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/article"
	"github.com/molecule-dev/molecule/go/resources/reaction"
)

func reactionSchema(pool database.Pool) []string {
	idDefault := generatedUUIDDefault(pool)
	return []string{
		`CREATE TABLE IF NOT EXISTS "reactions" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
		"userId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
		"type" VARCHAR(50) NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE ("resourceType", "resourceId", "userId", "type")
	)`,
		`CREATE INDEX IF NOT EXISTS "idx_reactions_user" ON "reactions" ("userId")`,
	}
}

func parentAccess(config map[string]resource.AccessPolicy, selected map[Resource]bool) resource.Access {
	policies := maps.Clone(config)
	if policies == nil {
		policies = make(map[string]resource.AccessPolicy)
	}
	if _, supplied := policies["project"]; selected[ResourceProject] && !supplied {
		policies["project"] = projectParentAccess
	}
	if selected[ResourceArticle] {
		return resource.NewAccess(policies).WithCanonicalPolicies(map[string]resource.CanonicalPolicy{
			"article": article.AuthorizeParent, "articles": article.AuthorizeParent,
		})
	}
	return resource.NewAccess(policies)
}

func projectParentAccess(ctx context.Context, store database.DataStore, request resource.AccessRequest) (bool, error) {
	if request.ViewerID == "" || !isID(request.ResourceID) {
		return false, nil
	}
	where := []database.Condition{
		{Field: "id", Operator: database.Equal, Value: request.ResourceID},
		{Field: "userId", Operator: database.Equal, Value: request.ViewerID},
	}
	if request.Action == resource.Create || request.Action == resource.Moderate {
		locked, err := store.UpdateMany(ctx, "projects", where, database.Record{"id": request.ResourceID})
		return locked.Affected == 1, err
	}
	row, err := store.FindOne(ctx, "projects", where)
	return row != nil, err
}

func reactionParent(w http.ResponseWriter, r *http.Request, viewer string) (resource.AccessRequest, bool) {
	parent := resource.AccessRequest{ResourceType: chi.URLParam(r, "resourceType"), ResourceID: chi.URLParam(r, "resourceId"), ViewerID: viewer}
	if !resourcewire.ReferenceSegment(parent.ResourceType) || !resourcewire.ReferenceSegment(parent.ResourceID) {
		httpmiddleware.WriteError(w, 400, "reaction.error.missingResource", "Resource type and ID are required")
		return resource.AccessRequest{}, false
	}
	return parent, true
}

func (h handlers) mountReactions(r chi.Router) {
	const path = "/{resourceType}/{resourceId}/reactions"
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Post(path, require(h.addReaction))
	r.Delete(path, require(h.removeReaction))
	r.Get(path, h.listReactions)
}

func (h handlers) addReaction(w http.ResponseWriter, r *http.Request, viewer identity) {
	parent, ok := reactionParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		return
	}
	kind, issues := reaction.ParseAdd(raw)
	if len(issues) != 0 {
		httpmiddleware.WriteError(w, 400, "reaction.error.validationFailed", strings.Join(issues, ", "))
		return
	}
	result, err := h.reactions.Add(r.Context(), parent, kind)
	reactionResponse(w, 201, result, err, "createFailed", "Failed to add reaction")
}

func (h handlers) removeReaction(w http.ResponseWriter, r *http.Request, viewer identity) {
	parent, ok := reactionParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	err := h.reactions.Remove(r.Context(), parent, r.URL.Query().Get("type"))
	reactionResponse(w, 204, nil, err, "deleteFailed", "Failed to remove reaction")
}

func (h handlers) listReactions(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	parent, ok := reactionParent(w, r, viewer.UserID)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	result, err := h.reactions.Summary(r.Context(), parent)
	reactionResponse(w, 200, result, err, "listFailed", "Failed to get reactions")
}

func reactionResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, reaction.ErrParent):
		httpmiddleware.WriteError(w, 404, "resource.error.notFound", "Not found.")
	case errors.Is(err, reaction.ErrUnauthorized):
		httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
	case errors.Is(err, reaction.ErrKind):
		httpmiddleware.WriteError(w, 400, "reaction.error.validationFailed", "type: Must contain between 1 and 50 characters")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "reaction.error."+code, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
