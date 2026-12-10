package app

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/project"
)

func projectSchema(pool database.Pool) []string {
	var idDefault string
	if sql, ok := pool.(database.UUIDDefaultSQL); ok {
		if expression := sql.UUIDDefaultExpression(); expression != "" {
			idDefault = " DEFAULT " + expression
		}
	}
	return []string{
		`CREATE TABLE IF NOT EXISTS "projects" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "userId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
		"name" TEXT NOT NULL, "slug" TEXT NOT NULL UNIQUE, "projectType" TEXT NOT NULL DEFAULT 'api',
		"framework" TEXT, "packages" JSONB NOT NULL DEFAULT '[]', "templateSlug" TEXT, "brandingSpec" JSONB,
		"envVars" JSONB NOT NULL DEFAULT '{}', "sandboxId" TEXT, "sandboxStatus" TEXT NOT NULL DEFAULT 'stopped',
		"productionRegion" TEXT, "lastActiveAt" TIMESTAMPTZ, "settings" JSONB NOT NULL DEFAULT '{}',
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "idx_projects_user_updated" ON "projects" ("userId", "updatedAt" DESC)`,
	}
}

func migrateProjectRegions(ctx context.Context, tx database.Transaction) error {
	columns, err := schemaColumns(ctx, tx, "projects", `SELECT * FROM "projects" WHERE 1 = 0`)
	if err != nil || slices.Contains(columns, "productionRegion") {
		return err
	}
	_, err = tx.Exec(ctx, `ALTER TABLE "projects" ADD COLUMN "productionRegion" TEXT`)
	return err
}

func (h handlers) mountProjects(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, 401, "user.error.unauthorized", "Unauthorized")
		})
	}
	r.Post("/projects", require(h.createProject))
	r.Get("/projects", require(h.listProjects))
	r.Get("/projects/{id}", require(h.readProject))
	r.Patch("/projects/{id}", require(h.updateProject))
	r.Delete("/projects/{id}", require(h.deleteProject))
}

func (h handlers) createProject(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input project.CreateInput
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.projects.Create(r.Context(), viewer.UserID, input)
	if err == nil && h.resourceEvents != nil {
		var framework, template any
		if input.Framework != nil {
			framework = *input.Framework
		}
		if input.Template != nil {
			template = *input.Template
		}
		h.resourceEvents.Record(analytics.Event{Name: "project.created", UserID: viewer.UserID, Properties: analytics.Properties{
			"projectType": string(input.Type), "framework": framework, "template": template,
			"packages": strings.Join(input.Packages[:min(10, len(input.Packages))], ","),
		}})
	}
	projectResponse(w, 201, result, err, "createFailed", "Failed to create project")
}

func (h handlers) listProjects(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.projects.List(r.Context(), viewer.UserID)
	projectResponse(w, 200, result, err, "listFailed", "Failed to list projects")
}

func (h handlers) readProject(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.projects.Get(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	projectResponse(w, 200, result, err, "readFailed", "Failed to read project")
}

func (h handlers) updateProject(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input project.UpdateInput
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.projects.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	projectResponse(w, 200, result, err, "updateFailed", "Failed to update project")
}

func (h handlers) deleteProject(w http.ResponseWriter, r *http.Request, viewer identity) {
	id := chi.URLParam(r, "id")
	err := h.projects.Delete(r.Context(), viewer.UserID, id)
	if err == nil && h.resourceEvents != nil {
		h.resourceEvents.Record(analytics.Event{Name: "project.deleted", UserID: viewer.UserID, Properties: analytics.Properties{"projectId": id}})
	}
	projectResponse(w, 204, nil, err, "deleteFailed", "Failed to delete project")
}

func projectResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, project.ErrForbidden):
		httpmiddleware.WriteError(w, 403, "project.error.forbidden", "Access denied")
	case errors.Is(err, project.ErrRequired):
		httpmiddleware.WriteError(w, 400, "project.error.nameAndTypeRequired", "Name and project type are required")
	case errors.Is(err, project.ErrType):
		httpmiddleware.WriteError(w, 400, "project.error.invalidType", "Unsupported projectType. Expected one of api, app, full-stack, static, status-page, status-page-edge")
	case errors.Is(err, project.ErrInput):
		httpmiddleware.WriteError(w, 400, "project.error.validationFailed", "Project fields are invalid")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "project.error."+code, message)
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
