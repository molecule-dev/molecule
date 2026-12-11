package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/task"
)

var taskSchema = []string{
	`CREATE TABLE IF NOT EXISTS "tasks" (
		"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL, "parent_id" UUID,
		"title" VARCHAR(1000) NOT NULL, "description" TEXT, "priority" SMALLINT NOT NULL DEFAULT 4 CHECK ("priority" BETWEEN 1 AND 4),
		"due_date" DATE, "due_time" VARCHAR(8), "recurrence_rule" VARCHAR(255), "position" NUMERIC NOT NULL DEFAULT 0,
		"is_completed" BOOLEAN NOT NULL DEFAULT FALSE, "completed_at" TIMESTAMPTZ,
		"created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "tasks_owner_id_index" ON "tasks" ("owner_id")`,
	`CREATE INDEX IF NOT EXISTS "tasks_parent_id_index" ON "tasks" ("parent_id")`,
	`CREATE INDEX IF NOT EXISTS "tasks_due_date_index" ON "tasks" ("due_date")`,
	`CREATE INDEX IF NOT EXISTS "tasks_is_completed_index" ON "tasks" ("is_completed")`,
	`CREATE INDEX IF NOT EXISTS "tasks_owner_completed_position_index" ON "tasks" ("owner_id", "is_completed", "position")`,
}

func (h handlers) mountTasks(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteJSON(w, 401, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
		})
	}
	r.Get("/tasks", require(h.listTasks))
	r.Post("/tasks", require(h.createTask))
	r.Post("/tasks/reorder", require(h.reorderTasks))
	r.Get("/tasks/{id}", require(h.readTask))
	r.Put("/tasks/{id}", require(h.updateTask))
	r.Delete("/tasks/{id}", require(h.deleteTask))
}

func (h handlers) listTasks(w http.ResponseWriter, r *http.Request, viewer identity) {
	options, issues := task.DecodeQuery(r.URL.Query())
	if len(issues) != 0 {
		taskResponse(w, 400, nil, &task.InvalidInput{Issues: issues})
		return
	}
	items, err := h.tasks.List(r.Context(), viewer.UserID, options)
	taskResponse(w, 200, items, err)
}

func (h handlers) createTask(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := taskInput(w, r)
	if !ok {
		return
	}
	result, err := h.tasks.Create(r.Context(), viewer.UserID, input)
	taskResponse(w, 201, result, err)
}

func (h handlers) readTask(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.tasks.Get(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	taskResponse(w, 200, result, err)
}

func (h handlers) updateTask(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := taskInput(w, r)
	if !ok {
		return
	}
	result, err := h.tasks.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	taskResponse(w, 200, result, err)
}

func (h handlers) deleteTask(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.tasks.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	taskResponse(w, 204, nil, err)
}

func (h handlers) reorderTasks(w http.ResponseWriter, r *http.Request, viewer identity) {
	var body json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &body) {
		return
	}
	items, issues := task.DecodePositions(body)
	if len(issues) != 0 {
		taskResponse(w, 400, nil, &task.InvalidInput{Issues: issues})
		return
	}
	n, err := h.tasks.Reorder(r.Context(), viewer.UserID, items)
	taskResponse(w, 200, object{"updated": n}, err)
}

func taskInput(w http.ResponseWriter, r *http.Request) (task.Input, bool) {
	var body json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &body) {
		return task.Input{}, false
	}
	input, issues := task.DecodeInput(body, r.Method == http.MethodPost)
	if len(issues) != 0 {
		taskResponse(w, 400, nil, &task.InvalidInput{Issues: issues})
		return task.Input{}, false
	}
	return input, true
}

func taskResponse(w http.ResponseWriter, status int, result any, err error) {
	var validationFailure *task.InvalidInput
	switch {
	case errors.As(err, &validationFailure):
		httpmiddleware.WriteJSON(w, 400, object{"error": httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"), "errors": validationFailure.Issues})
	case errors.Is(err, task.ErrNotFound):
		httpmiddleware.WriteJSON(w, 404, object{"error": httpmiddleware.ErrorMessage(w, "task.notFound", "Task not found")})
	case err != nil:
		httpmiddleware.WriteError(w, 500, "resource.error.internal", "Internal server error.")
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
