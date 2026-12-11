package share

import (
	"context"
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

// MutationHandlers are opt-in HTTP endpoints for the administration of shares.
// Mount them on application-owned routes. Update and revoke routes require an id path value.
type MutationHandlers struct {
	service *Service
	actor   func(*http.Request) string
}

// NewMutationHandlers takes an actor resolver backed by trusted authentication middleware.
// The application's ownership policy must also authorize the actor on the affected resource.
func NewMutationHandlers(service *Service, authenticatedActor func(*http.Request) string) (*MutationHandlers, error) {
	if service == nil || authenticatedActor == nil {
		return nil, ErrInput
	}
	return &MutationHandlers{service: service, actor: authenticatedActor}, nil
}

func (h *MutationHandlers) requestActor(w http.ResponseWriter, r *http.Request) string {
	w.Header().Set("Cache-Control", "no-store")
	if h != nil && h.actor != nil {
		if actor := h.actor(r); uuid.Valid(actor) {
			return actor
		}
	}
	httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
	return ""
}

func (h *MutationHandlers) Grant(w http.ResponseWriter, r *http.Request) {
	actor := h.requestActor(w, r)
	if actor == "" {
		return
	}
	input, ok := readMutation(w, r, createGrant)
	if !ok {
		return
	}
	editor, err := h.service.AuthorizeEditor(r.Context(), actor, input.ref)
	var result Grant
	if err == nil {
		result, err = editor.Grant(r.Context(), GrantInput{Principal: input.principal, Role: *input.role, ExpiresAt: input.expiry.Value})
	}
	mutationResult(w, http.StatusCreated, result, err, "grantFailed", "Failed to grant share")
}

func (h *MutationHandlers) Update(w http.ResponseWriter, r *http.Request) {
	actor, id := h.requestIdentity(w, r)
	if id == "" {
		return
	}
	input, ok := readMutation(w, r, updateGrant)
	if !ok {
		return
	}
	editor, err := h.service.editorForRecord(r.Context(), actor, grants, id, ErrNotFound)
	var result Grant
	if err == nil {
		result, err = editor.UpdateGrant(r.Context(), id, UpdateGrant{Role: input.role, ExpiresAt: input.expiry})
	}
	mutationResult(w, http.StatusOK, result, err, "updateFailed", "Failed to update share")
}

func (h *MutationHandlers) Revoke(w http.ResponseWriter, r *http.Request) {
	actor, id := h.requestIdentity(w, r)
	if id == "" {
		return
	}
	editor, err := h.service.editorForRecord(r.Context(), actor, grants, id, ErrNotFound)
	if err == nil {
		err = editor.RevokeGrant(r.Context(), id)
	}
	mutationResult(w, http.StatusNoContent, nil, err, "revokeFailed", "Failed to revoke share")
}

func (h *MutationHandlers) CreateLink(w http.ResponseWriter, r *http.Request) {
	actor := h.requestActor(w, r)
	if actor == "" {
		return
	}
	input, ok := readMutation(w, r, createLink)
	if !ok {
		return
	}
	editor, err := h.service.AuthorizeEditor(r.Context(), actor, input.ref)
	var result Link
	if err == nil {
		result, err = editor.CreateLink(r.Context(), *input.role, input.expiry.Value)
	}
	mutationResult(w, http.StatusCreated, result, err, "linkCreateFailed", "Failed to create share link")
}

func (h *MutationHandlers) RevokeLink(w http.ResponseWriter, r *http.Request) {
	actor, id := h.requestIdentity(w, r)
	if id == "" {
		return
	}
	editor, err := h.service.editorForRecord(r.Context(), actor, links, id, ErrLinkNotFound)
	var result Link
	if err == nil {
		result, err = editor.RevokeLink(r.Context(), id)
	}
	mutationResult(w, http.StatusOK, result, err, "linkRevokeFailed", "Failed to revoke share link")
}

func (h *MutationHandlers) requestIdentity(w http.ResponseWriter, r *http.Request) (actor, id string) {
	actor = h.requestActor(w, r)
	if actor != "" {
		id = r.PathValue("id")
		if id == "" {
			httpmiddleware.WriteError(w, http.StatusBadRequest, "share.error.missingId", "Share ID is required")
		}
	}
	return actor, id
}

func (s *Service) editorForRecord(ctx context.Context, actor, table, id string, missing error) (*Editor, error) {
	if !uuid.ValidStored(id) {
		return nil, missing
	}
	row, err := s.store.FindOne(ctx, table, []database.Condition{eq("id", id)})
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, missing
	}
	return s.AuthorizeEditor(ctx, actor, Ref{Type: asText(row, "resourceType"), ID: asText(row, "resourceId")})
}

func mutationResult(w http.ResponseWriter, status int, result any, err error, failure, fallback string) {
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, result)
	case errors.Is(err, ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "share.error.forbidden", "You are not allowed to manage shares on this resource")
	case errors.Is(err, ErrNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "share.error.notFound", "Share not found")
	case errors.Is(err, ErrLinkNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "share.error.linkNotFound", "Share link not found")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "share.error."+failure, fallback)
	}
}
