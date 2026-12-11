package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/message"
)

var directMessageSchema = []string{
	`CREATE TABLE IF NOT EXISTS "message_threads" (
		"id" UUID PRIMARY KEY NOT NULL, "participantAId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
		"participantBId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE, "lastMessageAt" TIMESTAMPTZ,
		"unreadCountA" INTEGER NOT NULL DEFAULT 0 CHECK ("unreadCountA" >= 0), "unreadCountB" INTEGER NOT NULL DEFAULT 0 CHECK ("unreadCountB" >= 0),
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		CONSTRAINT "message_threads_canonical_order" CHECK ("participantAId" < "participantBId"),
		CONSTRAINT "message_threads_pair_unique" UNIQUE ("participantAId", "participantBId")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_message_threads_b" ON "message_threads" ("participantBId")`,
	`CREATE INDEX IF NOT EXISTS "idx_message_threads_last_message" ON "message_threads" ("lastMessageAt" DESC)`,
	`CREATE TABLE IF NOT EXISTS "messages" (
		"id" UUID PRIMARY KEY NOT NULL, "threadId" UUID NOT NULL REFERENCES "message_threads" ("id") ON DELETE CASCADE,
		"senderId" UUID NOT NULL, "body" TEXT NOT NULL, "attachments" JSONB NOT NULL DEFAULT '[]',
		"createdAt" TIMESTAMPTZ NOT NULL, "editedAt" TIMESTAMPTZ, "deletedAt" TIMESTAMPTZ
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_messages_thread_created" ON "messages" ("threadId", "createdAt" DESC)`,
	`CREATE INDEX IF NOT EXISTS "idx_messages_sender" ON "messages" ("senderId")`,
}

func (h handlers) mountDirectMessages(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			directMessageResponse(w, 401, nil, message.ErrUnauthorized, "", "")
		})
	}
	r.Post("/message-threads", require(h.createDirectThread))
	r.Get("/message-threads", require(h.listDirectThreads))
	r.Get("/message-threads/unread-count", require(h.directUnreadCount))
	r.Get("/message-threads/{threadId}", require(h.readDirectThread))
	r.Get("/message-threads/{threadId}/messages", require(h.listDirectMessages))
	r.Post("/message-threads/{threadId}/messages", require(h.sendDirectMessage))
	r.Post("/message-threads/{threadId}/read", require(h.markDirectThreadRead))
	r.Patch("/message-threads/messages/{messageId}", require(h.editDirectMessage))
	r.Delete("/message-threads/messages/{messageId}", require(h.deleteDirectMessage))
}

func (h handlers) createDirectThread(w http.ResponseWriter, r *http.Request, viewer identity) {
	participant, ok := directMessageInput(w, r, message.DecodeThreadInput)
	if !ok {
		return
	}
	out, err := h.directMessages.GetOrCreateThread(r.Context(), viewer.UserID, participant)
	switch {
	case errors.Is(err, message.ErrInput):
		directMessageValidation(w, "Participant ID is invalid")
	case errors.Is(err, message.ErrThread):
		httpmiddleware.WriteError(w, 500, "message.error.threadCreateFailed", "Failed to create thread")
	default:
		directMessageResponse(w, 201, out, err, "threadCreateFailed", "Failed to create thread")
	}
}

func (h handlers) listDirectThreads(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, offset := queryDecimalBounds(r)
	if limit < 0 {
		limit = 1
	}
	out, err := h.directMessages.ListThreads(r.Context(), viewer.UserID, limit, offset)
	directMessageResponse(w, 200, out, err, "listThreadsFailed", "Failed to list threads")
}

func (h handlers) directUnreadCount(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.directMessages.Unread(r.Context(), viewer.UserID)
	directMessageResponse(w, 200, object{"unreadCount": out}, err, "unreadCountFailed", "Failed to get unread count")
}

func (h handlers) readDirectThread(w http.ResponseWriter, r *http.Request, viewer identity) {
	out, err := h.directMessages.Read(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"))
	directMessageResponse(w, 200, out, err, "readThreadFailed", "Failed to read thread")
}

func (h handlers) listDirectMessages(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, _ := queryDecimalBounds(r)
	if limit < 0 {
		limit = 1
	}
	threadID := chi.URLParam(r, "threadId")
	var before *time.Time
	if values := r.URL.Query()["before"]; len(values) == 1 && values[0] != "" {
		date, valid := directMessageCursor(values[0])
		if !valid {
			// Resolve the participant before disclosing a cursor error.
			if _, accessErr := h.directMessages.Read(r.Context(), viewer.UserID, threadID); accessErr != nil {
				directMessageResponse(w, 200, nil, accessErr, "listMessagesFailed", "Failed to list messages")
				return
			}
			directMessageValidation(w, "Invalid message timestamp")
			return
		}
		before = &date
	}
	out, err := h.directMessages.ListMessages(r.Context(), viewer.UserID, threadID, limit, before)
	directMessageResponse(w, 200, out, err, "listMessagesFailed", "Failed to list messages")
}

func directMessageCursor(value string) (time.Time, bool) {
	if strings.ContainsRune(value, ',') {
		return time.Time{}, false
	}
	value = strings.ToUpper(value)
	for _, format := range []string{time.RFC3339Nano, "2006-01-02T15:04Z07:00", "2006-01-02T15:04:05-0700", "2006-01-02T15:04-0700", time.DateOnly, "2006-01", "2006"} {
		if date, err := time.Parse(format, value); err == nil {
			return date.UTC().Truncate(time.Millisecond), true
		}
	}
	// JavaScript interprets an ISO date-time without an offset in the process time zone.
	for _, format := range []string{"2006-01-02T15:04:05", "2006-01-02T15:04"} {
		if date, err := time.ParseInLocation(format, value, time.Local); err == nil {
			return date.UTC().Truncate(time.Millisecond), true
		}
	}
	return time.Time{}, false
}

func (h handlers) sendDirectMessage(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := directMessageInput(w, r, message.DecodeSendInput)
	if !ok {
		return
	}
	out, err := h.directMessages.Send(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"), input.Body, input.Attachments)
	directMessageResponse(w, 201, out, err, "sendFailed", "Failed to send message")
}

func (h handlers) markDirectThreadRead(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.directMessages.MarkRead(r.Context(), viewer.UserID, chi.URLParam(r, "threadId"))
	directMessageResponse(w, 204, nil, err, "markReadFailed", "Failed to mark thread as read")
}

func (h handlers) editDirectMessage(w http.ResponseWriter, r *http.Request, viewer identity) {
	body, ok := directMessageInput(w, r, message.DecodeEditInput)
	if !ok {
		return
	}
	out, err := h.directMessages.Edit(r.Context(), viewer.UserID, chi.URLParam(r, "messageId"), body)
	directMessageResponse(w, 200, out, err, "editFailed", "Failed to edit message")
}

func (h handlers) deleteDirectMessage(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.directMessages.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "messageId"))
	directMessageResponse(w, 204, nil, err, "deleteFailed", "Failed to delete message")
}

func directMessageInput[T any](w http.ResponseWriter, r *http.Request, decode func(json.RawMessage) (T, []string)) (T, bool) {
	var raw json.RawMessage
	var zero T
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		return zero, false
	}
	input, issues := decode(raw)
	if len(issues) != 0 {
		directMessageValidation(w, strings.Join(issues, ", "))
		return zero, false
	}
	return input, true
}

func directMessageValidation(w http.ResponseWriter, diagnostic string) {
	httpmiddleware.WriteJSON(w, 400, httpmiddleware.ErrorBody{ErrorKey: "message.error.validationFailed", Error: diagnostic})
}

func directMessageResponse(w http.ResponseWriter, status int, result any, err error, code, label string) {
	switch {
	case errors.Is(err, message.ErrUnauthorized):
		httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
	case errors.Is(err, message.ErrParticipant):
		httpmiddleware.WriteError(w, 403, "message.error.notParticipant", "You are not a participant in this thread")
	case errors.Is(err, message.ErrThread):
		httpmiddleware.WriteError(w, 404, "message.error.threadNotFound", "Thread not found")
	case errors.Is(err, message.ErrMessage):
		httpmiddleware.WriteError(w, 404, "message.error.messageNotFound", "Message not found or not editable")
	case errors.Is(err, message.ErrSelf):
		httpmiddleware.WriteError(w, 400, "message.error.selfThread", "Cannot start a thread with yourself")
	case errors.Is(err, message.ErrInput):
		httpmiddleware.WriteError(w, 400, "message.error.validationFailed", "Invalid message details")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "message.error."+code, label)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
