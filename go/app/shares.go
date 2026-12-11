package app

import (
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/share"
)

const shareLinkResolvePath = "/resource-share-links/resolve/"

// ShareMutations returns handlers for application-owned routes using Molecule sessions.
// Configure ShareOwners to authorize mutations on the relevant resources.
func (a *Application) ShareMutations() (*share.MutationHandlers, error) {
	service, ok := bond.Get[*share.Service](a.Registry(), share.Category)
	if !ok || a.sessions == nil {
		return nil, errors.New("app: share mutations require the share and user resources")
	}
	return share.NewMutationHandlers(service, func(r *http.Request) string {
		actor, _ := a.AuthenticateAccount(r)
		return actor.UserID
	})
}

func shareSchema(pool database.Pool) []string {
	idDefault := generatedUUIDDefault(pool)
	return []string{
		`CREATE TABLE IF NOT EXISTS "resource-shares" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
		"principalType" VARCHAR(32) NOT NULL CHECK ("principalType" IN ('user','team','public')), "principalId" VARCHAR(255) NOT NULL,
		"role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer','commenter','editor','owner')), "grantedBy" UUID, "expiresAt" TIMESTAMPTZ,
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE ("resourceType","resourceId","principalType","principalId")
	)`,
		`CREATE INDEX IF NOT EXISTS "idx_resource_shares_principal" ON "resource-shares" ("principalType","principalId")`,
		`CREATE INDEX IF NOT EXISTS "idx_resource_shares_expiry" ON "resource-shares" ("expiresAt")`,
		`CREATE TABLE IF NOT EXISTS "resource-share-links" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL, "slug" VARCHAR(64) NOT NULL UNIQUE,
		"role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer','commenter','editor','owner')), "createdBy" UUID,
		"expiresAt" TIMESTAMPTZ, "revokedAt" TIMESTAMPTZ, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "idx_resource_share_links_resource" ON "resource-share-links" ("resourceType","resourceId")`,
		`CREATE TABLE IF NOT EXISTS "` + share.LockTable + `" ("slot" INTEGER PRIMARY KEY NOT NULL)`,
		resourceLockSeed(share.LockTable),
	}
}

func (h handlers) mountShares(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			w.Header().Set("Cache-Control", "no-store")
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Get("/resource-shares/{resourceType}/{resourceId}", require(h.listShares))
	r.Get("/resource-shares/{resourceType}/{resourceId}/role", require(h.effectiveShareRole))
	r.Get("/resource-share-links/{resourceType}/{resourceId}", require(h.listShareLinks))
	r.Get(shareLinkResolvePath+"{slug}", h.resolveShareLink)
}

func shareRef(r *http.Request) share.Ref {
	kind, id := resourceReference(r)
	return share.Ref{Type: kind, ID: id}
}

func (h handlers) listShares(w http.ResponseWriter, r *http.Request, viewer identity) {
	editor, err := h.shares.AuthorizeEditor(r.Context(), viewer.UserID, shareRef(r))
	if err != nil {
		shareResponse(w, nil, err, "listFailed", "Failed to list shares")
		return
	}
	params := r.URL.Query()
	limit, _ := decimalPrefix(params.Get("limit"))
	offset, _ := decimalPrefix(params.Get("offset"))
	result, err := editor.ListGrants(r.Context(), share.ShareQuery{PrincipalType: share.PrincipalType(params.Get("principalType")),
		Limit: limit, Offset: offset})
	shareResponse(w, result, err, "listFailed", "Failed to list shares")
}

func (h handlers) effectiveShareRole(w http.ResponseWriter, r *http.Request, viewer identity) {
	role, err := h.shares.RoleForActor(r.Context(), shareRef(r), viewer.UserID)
	var result *share.Role
	if role != "" {
		result = &role
	}
	shareResponse(w, object{"role": result}, err, "readFailed", "Failed to read effective role")
}

func (h handlers) listShareLinks(w http.ResponseWriter, r *http.Request, viewer identity) {
	editor, err := h.shares.AuthorizeEditor(r.Context(), viewer.UserID, shareRef(r))
	if err != nil {
		shareResponse(w, nil, err, "linkListFailed", "Failed to list share links")
		return
	}
	result, err := editor.ListLinks(r.Context())
	shareResponse(w, object{"data": result}, err, "linkListFailed", "Failed to list share links")
}

func (h handlers) resolveShareLink(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	limit, err := h.limiter.provider.Consume(r.Context(), "resource:share:resolve-link:ip:"+ratelimit.Peer(r), 1, ratelimit.Override{})
	if err != nil {
		httpmiddleware.WriteError(w, http.StatusServiceUnavailable, "config.notConfigured", "Share link resolution is temporarily unavailable")
		return
	}
	if !writeResourceRateLimit(w, limit) {
		return
	}
	result, err := h.shares.ResolveLink(r.Context(), resourcePathParameter(r, "slug"))
	shareResponse(w, result, err, "linkResolveFailed", "Failed to resolve share link")
}

func shareResponse(w http.ResponseWriter, value any, err error, key, message string) {
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, http.StatusOK, value)
	case errors.Is(err, share.ErrRef):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "share.error.missingResource", "Resource type and ID are required")
	case errors.Is(err, share.ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "share.error.forbidden", "You are not allowed to manage shares on this resource")
	case errors.Is(err, share.ErrLinkNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "share.error.linkNotFound", "Share link not found")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "share.error."+key, message)
	}
}
