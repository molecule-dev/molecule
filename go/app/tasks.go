package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/task"
	"github.com/molecule-dev/molecule/go/utilities/validation"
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
	query := r.URL.Query()
	options := task.Query{DueDate: query.Get("due_date"), Filter: query.Get("filter")}
	if query.Has("parent_id") {
		value := query.Get("parent_id")
		options.ParentID = task.Optional[*string]{Value: &value, Set: true}
	}
	if query.Has("completed") {
		// Zod's coerce.boolean follows JavaScript string truthiness.
		complete := query.Get("completed") != "" || len(query["completed"]) > 1
		options.Completed = &complete
	}
	var issues []validation.Issue
	for _, bound := range []struct {
		name      string
		low, high float64
	}{{"limit", 1, 500}, {"offset", 0, 2147483647}} {
		if !query.Has(bound.name) {
			continue
		}
		raw, valid := queryNumber(query.Get(bound.name))
		if query.Get(bound.name) == "" {
			raw, valid = 0, true
		}
		if !valid || len(query[bound.name]) != 1 || math.Trunc(raw) != raw || raw < bound.low || raw > bound.high {
			issues = append(issues, validation.Issue{Field: bound.name, Message: "Expected a valid integer", Code: "invalid_value"})
			continue
		}
		value := int(raw)
		if bound.name == "limit" {
			options.Limit = &value
		} else {
			options.Offset = value
		}
	}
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
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	var items []task.Position
	if json.Unmarshal(body["tasks"], &items) != nil {
		taskResponse(w, 400, nil, &task.InvalidInput{Issues: []validation.Issue{
			{Field: "tasks", Message: "Expected an array of task positions", Code: "invalid_type"},
		}})
		return
	}
	n, err := h.tasks.Reorder(r.Context(), viewer.UserID, items)
	taskResponse(w, 200, object{"updated": n}, err)
}

func taskInput(w http.ResponseWriter, r *http.Request) (task.Input, bool) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return task.Input{}, false
	}
	var input task.Input
	var issues []validation.Issue
	fields := []struct {
		name   string
		target any
	}{{"title", &input.Title}, {"description", &input.Description}, {"parent_id", &input.ParentID},
		{"priority", &input.Priority}, {"due_date", &input.DueDate}, {"due_time", &input.DueTime},
		{"recurrence_rule", &input.RecurrenceRule}, {"position", &input.Position},
	}
	if r.Method == http.MethodPut {
		fields = append(fields, struct {
			name   string
			target any
		}{"is_completed", &input.Completed})
	}
	for _, field := range fields {
		if raw, present := body[field.name]; present && json.Unmarshal(raw, field.target) != nil {
			issues = append(issues, validation.Issue{Field: field.name, Message: "Invalid input type", Code: "invalid_type"})
		}
	}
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
