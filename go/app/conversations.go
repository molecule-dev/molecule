package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/aiconversation"
)

var conversationSchema = []string{
	`CREATE TABLE IF NOT EXISTS "conversations" (
		"id" UUID PRIMARY KEY NOT NULL, "projectId" UUID NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
		"messages" JSONB NOT NULL DEFAULT '[]', "aiContext" JSONB NOT NULL DEFAULT '{}',
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "conversations_projectId_index" ON "conversations" ("projectId")`,
}

func (h handlers) mountConversations(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "conversation.error.unauthorized", "Unauthorized")
		})
	}
	r.Post("/projects/{projectId}/chat", require(h.chat))
	r.Get("/projects/{projectId}/chat", require(h.conversationHistory))
	r.Delete("/projects/{projectId}/chat", require(h.clearConversation))
}

func (h handlers) conversationHistory(w http.ResponseWriter, r *http.Request, viewer identity) {
	messages, err := h.conversations.History(r.Context(), viewer.UserID, chi.URLParam(r, "projectId"))
	conversationResponse(w, 200, object{"messages": messages}, err, "historyFailed", "Failed to load conversation history")
}

func (h handlers) clearConversation(w http.ResponseWriter, r *http.Request, viewer identity) {
	var id string
	if ids := r.URL.Query()["conversationId"]; len(ids) == 1 {
		id = ids[0]
	}
	err := h.conversations.Clear(r.Context(), viewer.UserID, chi.URLParam(r, "projectId"), id)
	conversationResponse(w, 204, nil, err, "clearFailed", "Failed to clear conversation")
}

func (h handlers) conversationAllowed(w http.ResponseWriter, r *http.Request, actor string) bool {
	decision, err := h.limiter.provider.Consume(r.Context(), "resource:ai-conversation:chat:actor:"+actor, 1, ratelimit.Override{})
	if err == nil {
		w.Header().Set("RateLimit-Limit", strconv.FormatInt(decision.Total, 10))
		w.Header().Set("RateLimit-Remaining", strconv.FormatInt(decision.Remaining, 10))
		reset := decision.ResetAt.Unix()
		if decision.ResetAt.Nanosecond() != 0 {
			reset++
		}
		w.Header().Set("RateLimit-Reset", strconv.FormatInt(reset, 10))
		if decision.Allowed && !decision.Degraded {
			return true
		}
	}
	w.Header().Set("Retry-After", strconv.FormatInt(max(decision.RetryAfter, 1), 10))
	httpmiddleware.WriteError(w, 429, "rateLimit.error.tooManyRequests", "Too many requests. Please try again later.")
	return false
}

func (h handlers) chat(w http.ResponseWriter, r *http.Request, viewer identity) {
	project := chi.URLParam(r, "projectId")
	if err := h.conversations.Authorize(r.Context(), viewer.UserID, project); err != nil {
		conversationResponse(w, 0, nil, err, "updateFailed", "Failed to update conversation")
		return
	}
	if !h.conversationAllowed(w, r, viewer.UserID) {
		return
	}
	var input aiconversation.Input
	if r.ContentLength != 0 {
		var raw json.RawMessage
		if !httpmiddleware.ParseJSONValue(r, w, &raw) {
			return
		}
		var err error
		input, err = aiconversation.DecodeChatInput(raw)
		if err != nil {
			conversationResponse(w, 0, nil, err, "updateFailed", "Failed to update conversation")
			return
		}
	}
	controller := http.NewResponseController(w)
	started := false
	err := h.conversations.Chat(r.Context(), viewer.UserID, project, input, func(event aiconversation.Event) error {
		if !started {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache, no-store")
			w.Header().Set("X-Accel-Buffering", "no")
			started = true
		}
		if event.ErrorKey != "" {
			event.Message = httpmiddleware.ErrorMessage(w, event.ErrorKey, event.Message)
		}
		data, err := json.Marshal(event)
		if err != nil {
			return err
		}
		if _, err = fmt.Fprintf(w, "data: %s\n\n", data); err != nil {
			return err
		}
		return controller.Flush()
	})
	if err != nil && !started {
		conversationResponse(w, 0, nil, err, "updateFailed", "Failed to update conversation")
	}
}

func conversationResponse(w http.ResponseWriter, status int, value any, err error, key, fallback string) {
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, aiconversation.ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "conversation.error.forbidden", "Access denied")
	case errors.Is(err, aiconversation.ErrMessage):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "conversation.error.messageRequired", "message is required")
	case errors.Is(err, aiconversation.ErrAttachment):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "conversation.error.invalidAttachment", "Invalid attachment")
	case errors.Is(err, aiconversation.ErrModel):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "conversation.error.modelUnavailable", "Requested model is unavailable")
	case errors.Is(err, aiconversation.ErrIDRequired):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "conversation.error.idRequired", "conversationId is required when the project has more than one conversation")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "conversation.error."+key, fallback)
	}
}
