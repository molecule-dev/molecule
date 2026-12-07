package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/thread"
)

var threadSchema = []string{
	`CREATE TABLE IF NOT EXISTS "threads" (
		"id" UUID PRIMARY KEY NOT NULL, "title" VARCHAR(500) NOT NULL,
		"creatorId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
		"resourceType" VARCHAR(255), "resourceId" VARCHAR(255), "closed" BOOLEAN NOT NULL DEFAULT FALSE,
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_threads_creator" ON "threads" ("creatorId", "updatedAt")`,
	`CREATE INDEX IF NOT EXISTS "idx_threads_resource" ON "threads" ("resourceType", "resourceId")`,
	`CREATE TABLE IF NOT EXISTS "thread_messages" (
		"id" UUID PRIMARY KEY NOT NULL, "threadId" UUID NOT NULL REFERENCES "threads" ("id") ON DELETE CASCADE,
		"userId" UUID NOT NULL, "body" TEXT NOT NULL, "editedAt" TIMESTAMPTZ,
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL, UNIQUE ("threadId", "id")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_thread_messages_thread_created" ON "thread_messages" ("threadId", "createdAt")`,
	`CREATE INDEX IF NOT EXISTS "idx_thread_messages_user" ON "thread_messages" ("userId")`,
	`CREATE TABLE IF NOT EXISTS "thread_read_status" (
		"threadId" UUID NOT NULL, "userId" UUID NOT NULL, "lastReadMessageId" UUID NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		PRIMARY KEY ("threadId", "userId"),
		FOREIGN KEY ("threadId", "lastReadMessageId") REFERENCES "thread_messages" ("threadId", "id") ON DELETE CASCADE
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_thread_read_status_message" ON "thread_read_status" ("threadId", "lastReadMessageId")`,
	`CREATE INDEX IF NOT EXISTS "idx_thread_read_status_user" ON "thread_read_status" ("userId")`,
}

func (h handlers) mountThreads(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			threadResponse(w, 401, nil, thread.ErrUnauthorized, "", "")
		})
	}
	r.Post("/threads", require(h.createThread))
	r.Get("/threads", require(h.listThreads))
	r.Get("/threads/unread", require(h.unreadThreads))
	r.Get("/threads/{threadId}", require(h.readThread))
	r.Patch("/threads/{threadId}", require(h.updateThread))
	r.Delete("/threads/{threadId}", require(h.deleteThread))
	r.Get("/threads/{threadId}/messages", require(h.listThreadMessages))
	r.Post("/threads/{threadId}/messages", require(h.createThreadMessage))
	r.Put("/threads/messages/{messageId}", require(h.updateThreadMessage))
	r.Delete("/threads/messages/{messageId}", require(h.deleteThreadMessage))
	r.Post("/threads/{threadId}/read", require(h.markThreadRead))
}

func (h handlers) createThread(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input thread.Create
	if !threadInput(w, r, &input) {
		return
	}
	result, err := h.threads.Create(r.Context(), viewer.UserID, input)
	threadResponse(w, 201, result, err, "createFailed", "Failed to create thread")
}

func (h handlers) listThreads(w http.ResponseWriter, r *http.Request, viewer identity) {
	query := r.URL.Query()
	limit, offset := queryLimitOffset(r)
	filters := thread.Query{Limit: limit, Offset: offset, ResourceType: query.Get("resourceType"), ResourceID: query.Get("resourceId")}
	if raw := query.Get("closed"); raw == "true" || raw == "false" {
		value := raw == "true"
		filters.Closed = &value
	}
	out, err := h.threads.List(r.Context(), viewer.UserID, filters)
	threadResponse(w, 200, out, err, "listFailed", "Failed to list threads")
}

func (h handlers) unreadThreads(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.threads.Unread(r.Context(), viewer.UserID)
	threadResponse(w, 200, object{"count": out}, err, "unreadFailed", "Failed to get unread count")
}

func (h handlers) readThread(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.threads.Read(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"))
	threadResponse(w, 200, out, err, "readFailed", "Failed to read thread")
}

func (h handlers) updateThread(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input thread.Update
	if !threadInput(w, r, &input) {
		return
	}
	out, err := h.threads.Update(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"), input)
	threadResponse(w, 200, out, err, "updateFailed", "Failed to update thread")
}

func (h handlers) deleteThread(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.threads.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"))
	threadResponse(w, 204, nil, err, "deleteFailed", "Failed to delete thread")
}

func (h handlers) listThreadMessages(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, offset := queryLimitOffset(r)
	out, err := h.threads.Messages(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"), limit, offset)
	threadResponse(w, 200, out, err, "messagesFailed", "Failed to list messages")
}

func (h handlers) createThreadMessage(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		Body string `json:"body"`
	}
	if !threadInput(w, r, &input) {
		return
	}
	out, err := h.threads.AddMessage(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"), input.Body)
	if errors.Is(err, thread.ErrNotFound) {
		httpmiddleware.WriteError(w, 404, "thread.error.closedOrNotFound", "Thread is closed or not found")
		return
	}
	threadResponse(w, 201, out, err, "messageFailed", "Failed to create message")
}

func (h handlers) updateThreadMessage(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		Body string `json:"body"`
	}
	if !threadInput(w, r, &input) {
		return
	}
	out, err := h.threads.UpdateMessage(r.Context(), viewer.UserID, chi.URLParam(r, "messageId"), input.Body)
	threadResponse(w, 200, out, err, "updateMessageFailed", "Failed to update message")
}

func (h handlers) deleteThreadMessage(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.threads.DeleteMessage(r.Context(), viewer.UserID, chi.URLParam(r, "messageId"))
	threadResponse(w, 204, nil, err, "deleteMessageFailed", "Failed to delete message")
}

func (h handlers) markThreadRead(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		LastReadMessageID json.RawMessage `json:"lastReadMessageId"`
	}
	if !parseOptionalJSON(r, w, &input) {
		return
	}
	var message string
	if json.Unmarshal(input.LastReadMessageID, &message) != nil || message == "" {
		httpmiddleware.WriteError(w, 400, "thread.error.missingMessageId", "Message ID is required")
		return
	}
	err := h.threads.MarkRead(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"), message)
	threadResponse(w, 204, nil, err, "markReadFailed", "Failed to mark thread as read")
}

func threadInput(w http.ResponseWriter, r *http.Request, input any) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return false
	}
	if json.Unmarshal(raw, input) != nil {
		threadResponse(w, 400, nil, thread.ErrInput, "", "")
		return false
	}
	return true
}

func threadResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, thread.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "resource.error.notFound", "Not found.")
	case errors.Is(err, thread.ErrUnauthorized):
		httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
	case errors.Is(err, thread.ErrInput):
		httpmiddleware.WriteError(w, 400, "thread.error.validationFailed", "Invalid thread input")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "thread.error."+code, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
