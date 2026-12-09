package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/workspace"
	"github.com/molecule-dev/molecule/go/utilities/validation"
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
	input, ok := workspaceJSON(w, r, workspace.DecodeCreate, false)
	if !ok {
		return
	}
	out, err := h.workspaces.Create(r.Context(), viewer.UserID, input)
	workspaceResponse(w, 201, out, err, "createFailed", "Failed to create workspace")
}

func (h handlers) listWorkspaces(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, offset := queryDecimalBounds(r)
	out, err := h.workspaces.List(r.Context(), viewer.UserID, limit, offset)
	workspaceResponse(w, 200, out, err, "listFailed", "Failed to list workspaces")
}

func (h handlers) readWorkspace(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.workspaces.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	workspaceResponse(w, 200, out, err, "readFailed", "Failed to read workspace")
}

func (h handlers) updateWorkspace(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := workspaceJSON(w, r, workspace.DecodeUpdate, false)
	if !ok {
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
	role, ok := workspaceJSON(w, r, workspace.DecodeRole, false)
	if !ok {
		return
	}
	out, err := h.workspaces.UpdateMemberRole(r.Context(), viewer.UserID, chi.URLParam(r, "id"), chi.URLParam(r, "userId"), role)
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
	input, ok := workspaceJSON(w, r, workspace.DecodeInvite, false)
	if !ok {
		return
	}
	out, err := h.workspaces.InviteMember(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input.Email, input.Role)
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
	token, ok := workspaceJSON(w, r, workspace.DecodeAccept, true)
	if !ok {
		return
	}
	out, err := h.workspaces.AcceptInvite(r.Context(), viewer.UserID, token)
	workspaceResponse(w, 200, out, err, "acceptFailed", "Failed to accept invite")
}

func (h handlers) revokeWorkspaceInvite(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.workspaces.RevokeInvite(r.Context(), viewer.UserID, chi.URLParam(r, "id"), chi.URLParam(r, "inviteId"))
	workspaceResponse(w, 204, nil, err, "revokeFailed", "Failed to revoke invite")
}

func workspaceJSON[T any](w http.ResponseWriter, r *http.Request, decode func(json.RawMessage) (T, []validation.Issue), acceptInvite bool) (T, bool) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		var zero T
		return zero, false
	}
	input, issues := decode(raw)
	if len(issues) == 0 {
		return input, true
	}
	if acceptInvite {
		httpmiddleware.WriteError(w, 400, "workspace.error.invalidInvite", "Invalid invite")
		return input, false
	}
	problems := make([]string, len(issues))
	for i, issue := range issues {
		problems[i] = issue.Field + ": " + issue.Message
	}
	httpmiddleware.WriteJSON(w, 400, object{"error": strings.Join(problems, ", "), "errorKey": "workspace.error.validationFailed"})
	return input, false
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
	case errors.Is(err, workspace.ErrSlugTaken):
		httpmiddleware.WriteError(w, 409, "workspace.error.slugTaken", "Workspace slug already in use")
	case errors.Is(err, workspace.ErrNotMember):
		httpmiddleware.WriteError(w, 403, "workspace.error.notAMember", "Insufficient role for this workspace")
	case errors.Is(err, workspace.ErrRole):
		httpmiddleware.WriteError(w, 403, "workspace.error.insufficientRole", "Insufficient role for this workspace")
	case errors.Is(err, workspace.ErrGrant):
		message := "Cannot assign a role higher than your own"
		if code == "inviteFailed" {
			message = "Cannot invite with a role higher than your own"
		}
		httpmiddleware.WriteError(w, 403, "workspace.error.cannotGrantHigherRole", message)
	case errors.Is(err, workspace.ErrLastOwner):
		message := "Cannot remove the last owner"
		if code == "updateRoleFailed" {
			message = "Cannot demote the last owner"
		}
		httpmiddleware.WriteError(w, 409, "workspace.error.lastOwner", message)
	case err != nil:
		httpmiddleware.WriteError(w, 500, "workspace.error."+code, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, out)
	}
}
