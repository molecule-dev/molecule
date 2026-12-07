package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/workspace"
)

var workspaceSchema = []string{
	`CREATE TABLE IF NOT EXISTS "workspaces" (
		"id" UUID PRIMARY KEY NOT NULL, "ownerId" UUID NOT NULL, "name" VARCHAR(255) NOT NULL,
		"slug" VARCHAR(255) NOT NULL UNIQUE, "createdAt" TIMESTAMPTZ NOT NULL,
		"updatedAt" TIMESTAMPTZ NOT NULL, "deletedAt" TIMESTAMPTZ
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_workspaces_owner" ON "workspaces" ("ownerId")`,
	`CREATE TABLE IF NOT EXISTS "workspace_members" (
		"workspaceId" UUID NOT NULL REFERENCES "workspaces" ("id") ON DELETE CASCADE,
		"userId" UUID NOT NULL, "role" VARCHAR(16) NOT NULL CHECK ("role" IN ('member', 'admin', 'owner')),
		"joinedAt" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("workspaceId", "userId")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_workspace_members_user" ON "workspace_members" ("userId")`,
	`CREATE TABLE IF NOT EXISTS "workspace_invites" (
		"id" UUID PRIMARY KEY NOT NULL, "workspaceId" UUID NOT NULL REFERENCES "workspaces" ("id") ON DELETE CASCADE,
		"email" VARCHAR(255) NOT NULL, "role" VARCHAR(16) NOT NULL CHECK ("role" IN ('member', 'admin', 'owner')),
		"token" VARCHAR(128) NOT NULL UNIQUE, "expiresAt" TIMESTAMPTZ NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL,
		"acceptedAt" TIMESTAMPTZ
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_workspace_invites_workspace" ON "workspace_invites" ("workspaceId")`,
	`CREATE INDEX IF NOT EXISTS "idx_workspace_invites_email" ON "workspace_invites" ("email")`,
}

func (h handlers) mountWorkspaces(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			w.Header().Set("Cache-Control", "no-store")
			next(w, r, viewer)
		}, func(w http.ResponseWriter) { workspaceResponse(w, 401, nil, workspace.ErrAuth, "", "") })
	}
	r.Post("/workspaces", require(h.createWorkspace))
	r.Get("/workspaces", require(h.listWorkspaces))
	r.Post("/workspaces/invites/accept", require(h.acceptWorkspaceInvite))
	r.Get("/workspaces/{id}", require(h.readWorkspace))
	r.Patch("/workspaces/{id}", require(h.updateWorkspace))
	r.Delete("/workspaces/{id}", require(h.deleteWorkspace))
	r.Get("/workspaces/{id}/members", require(h.listWorkspaceMembers))
	r.Patch("/workspaces/{id}/members/{userId}", require(h.updateWorkspaceMember))
	r.Delete("/workspaces/{id}/members/{userId}", require(h.removeWorkspaceMember))
	r.Post("/workspaces/{id}/invites", require(h.inviteWorkspaceMember))
	r.Get("/workspaces/{id}/invites", require(h.listWorkspaceInvites))
	r.Delete("/workspaces/{id}/invites/{inviteId}", require(h.revokeWorkspaceInvite))
}

func (h handlers) createWorkspace(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input workspace.Input
	if !workspaceJSON(w, r, &input, workspace.ErrInput, "name", "slug") {
		return
	}
	out, err := h.workspaces.Create(r.Context(), viewer.UserID, input)
	workspaceResponse(w, 201, out, err, "createFailed", "Failed to create workspace")
}

func (h handlers) listWorkspaces(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, offset := queryLimitOffset(r)
	out, err := h.workspaces.List(r.Context(), viewer.UserID, limit, offset)
	workspaceResponse(w, 200, out, err, "listFailed", "Failed to list workspaces")
}

func (h handlers) readWorkspace(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.workspaces.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	workspaceResponse(w, 200, out, err, "readFailed", "Failed to read workspace")
}

func (h handlers) updateWorkspace(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input workspace.Input
	if !workspaceJSON(w, r, &input, workspace.ErrInput, "name", "slug") {
		return
	}
	out, err := h.workspaces.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	workspaceResponse(w, 200, out, err, "updateFailed", "Failed to update workspace")
}

func (h handlers) deleteWorkspace(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.workspaces.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	workspaceResponse(w, 204, nil, err, "deleteFailed", "Failed to delete workspace")
}

func (h handlers) listWorkspaceMembers(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.workspaces.ListMembers(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	workspaceResponse(w, 200, object{"data": out}, err, "listMembersFailed", "Failed to list members")
}

func (h handlers) updateWorkspaceMember(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct{ Role workspace.Role }
	if !workspaceJSON(w, r, &input, workspace.ErrInput, "role") {
		return
	}
	out, err := h.workspaces.UpdateMemberRole(r.Context(), viewer.UserID, chi.URLParam(r, "id"), chi.URLParam(r, "userId"), input.Role)
	workspaceResponse(w, 200, out, err, "updateRoleFailed", "Failed to update workspace member role")
}

func (h handlers) removeWorkspaceMember(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.workspaces.RemoveMember(r.Context(), viewer.UserID, chi.URLParam(r, "id"), chi.URLParam(r, "userId"))
	workspaceResponse(w, 204, nil, err, "removeMemberFailed", "Failed to remove member")
}

func (h handlers) inviteWorkspaceMember(w http.ResponseWriter, r *http.Request, viewer identity) {
	if !h.limiter.allow(w, r, "workspace-create-invite", viewer.UserID, 30) {
		return
	}
	var input struct {
		Email string
		Role  *workspace.Role
	}
	if !workspaceJSON(w, r, &input, workspace.ErrInput, "email", "role") {
		return
	}
	role := workspace.Member
	if input.Role != nil {
		role = *input.Role
		if !workspace.ValidRole(role) {
			workspaceResponse(w, 400, nil, workspace.ErrInput, "", "")
			return
		}
	}
	out, err := h.workspaces.InviteMember(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input.Email, role)
	workspaceResponse(w, 201, out, err, "inviteFailed", "Failed to invite member")
}

func (h handlers) listWorkspaceInvites(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.workspaces.ListInvites(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	workspaceResponse(w, 200, object{"data": out}, err, "listInvitesFailed", "Failed to list invites")
}

func (h handlers) acceptWorkspaceInvite(w http.ResponseWriter, r *http.Request, viewer identity) {
	if !h.limiter.allow(w, r, "workspace-accept-invite", viewer.UserID, 30) {
		return
	}
	var input struct{ Token string }
	if !workspaceJSON(w, r, &input, workspace.ErrInvite, "token") {
		return
	}
	out, err := h.workspaces.AcceptInvite(r.Context(), viewer.UserID, input.Token)
	workspaceResponse(w, 200, out, err, "acceptFailed", "Failed to accept invite")
}

func (h handlers) revokeWorkspaceInvite(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.workspaces.RevokeInvite(r.Context(), viewer.UserID, chi.URLParam(r, "id"), chi.URLParam(r, "inviteId"))
	workspaceResponse(w, 204, nil, err, "revokeFailed", "Failed to revoke invite")
}

func workspaceJSON(w http.ResponseWriter, r *http.Request, dest any, failed error, nonNullable ...string) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil || json.Unmarshal(raw, dest) != nil {
		workspaceResponse(w, 400, nil, failed, "", "")
		return false
	}
	for _, name := range nonNullable {
		if bytes.Equal(fields[name], []byte("null")) {
			workspaceResponse(w, 400, nil, failed, "", "")
			return false
		}
	}
	return true
}

func workspaceResponse(w http.ResponseWriter, status int, out any, err error, code, message string) {
	switch {
	case errors.Is(err, workspace.ErrAuth):
		httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
	case errors.Is(err, workspace.ErrInput):
		httpmiddleware.WriteError(w, 400, "workspace.error.validationFailed", "Invalid workspace input")
	case errors.Is(err, workspace.ErrInvite):
		httpmiddleware.WriteError(w, 400, "workspace.error.invalidInvite", "Invalid or expired invite")
	case errors.Is(err, workspace.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "workspace.error.notFound", "Workspace not found")
	case errors.Is(err, workspace.ErrNotMember):
		httpmiddleware.WriteError(w, 403, "workspace.error.notAMember", "Insufficient role for this workspace")
	case errors.Is(err, workspace.ErrRole):
		httpmiddleware.WriteError(w, 403, "workspace.error.insufficientRole", "Insufficient role for this workspace")
	case errors.Is(err, workspace.ErrGrant):
		httpmiddleware.WriteError(w, 403, "workspace.error.cannotGrantHigherRole", "Cannot grant a role higher than your own")
	case errors.Is(err, workspace.ErrLastOwner):
		httpmiddleware.WriteError(w, 409, "workspace.error.lastOwner", "Cannot remove or demote the last owner")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "workspace.error."+code, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, out)
	}
}
