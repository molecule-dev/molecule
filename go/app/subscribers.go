package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/subscriber"
)

var subscriberSchema = []string{
	`CREATE TABLE IF NOT EXISTS "subscribers" (
		"id" UUID PRIMARY KEY NOT NULL, "channel" TEXT NOT NULL CHECK ("channel" IN ('email', 'sms', 'webhook')),
		"address" TEXT NOT NULL, "topic" TEXT, "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'confirmed', 'unsubscribed')),
		"confirmToken" TEXT NOT NULL, "unsubscribeToken" TEXT NOT NULL, "metadata" TEXT, "confirmedAt" TIMESTAMPTZ,
		"unsubscribedAt" TIMESTAMPTZ, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_channel_address_topic" ON "subscribers" ("channel", "address", COALESCE("topic", ''))`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_confirmToken" ON "subscribers" ("confirmToken")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_unsubscribeToken" ON "subscribers" ("unsubscribeToken")`,
	`CREATE INDEX IF NOT EXISTS "idx_subscribers_status" ON "subscribers" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_subscribers_topic" ON "subscribers" ("topic")`,
}

type subscriberAdminHandler func(http.ResponseWriter, *http.Request, identity, *subscriber.Manager)

func (h handlers) subscriberAdmin(next subscriberAdminHandler) http.HandlerFunc {
	return h.auth.require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
		manager, err := h.subscribers.SessionManager(r.Context(), viewer.Claims)
		if err != nil {
			subscriberResponse(w, 403, nil, err, "", "")
			return
		}
		next(w, r, viewer, manager)
	})
}

func (h handlers) mountSubscribers(r chi.Router) {
	r.Post("/subscribers", h.subscriberAdmin(h.createSubscriber))
	r.Get("/subscribers", h.subscriberAdmin(h.listSubscribers))
	r.Get("/subscribers/{id}", h.subscriberAdmin(h.readSubscriber))
	r.Delete("/subscribers/{id}", h.subscriberAdmin(h.deleteSubscriber))
	r.Get("/subscribers/confirm/{token}", h.limiter.wrap("subscriber:confirm", 30, h.confirmSubscriber))
	r.Post("/subscribers/unsubscribe/{token}", h.limiter.wrap("subscriber:unsubscribe", 30, h.unsubscribeSubscriber))
}

func (h handlers) createSubscriber(w http.ResponseWriter, r *http.Request, viewer identity, manager *subscriber.Manager) {
	if !h.limiter.allow(w, r, "subscriber:subscribe", viewer.UserID, 30) {
		return
	}
	prepareSubscriberTokenResponse(w)
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	var input subscriber.Input
	if json.Unmarshal(body["channel"], &input.Channel) != nil {
		subscriberResponse(w, 400, nil, subscriber.ErrInvalidChannel, "", "")
		return
	}
	if json.Unmarshal(body["address"], &input.Address) != nil {
		subscriberResponse(w, 400, nil, subscriber.ErrInvalidAddress, "", "")
		return
	}
	_ = json.Unmarshal(body["topic"], &input.Topic)
	input.Metadata = body["metadata"]
	result, err := manager.Create(r.Context(), input)
	subscriberResponse(w, 201, result, err, "createFailed", "Failed to create subscriber")
}

func (h handlers) listSubscribers(w http.ResponseWriter, r *http.Request, _ identity, manager *subscriber.Manager) {
	params := r.URL.Query()
	if values, exists := params["channel"]; exists && (len(values) != 1 || !subscriber.IsChannel(subscriber.Channel(values[0]))) {
		subscriberResponse(w, 400, nil, subscriber.ErrInvalidChannel, "", "")
		return
	}
	if values, exists := params["status"]; exists && (len(values) != 1 || !subscriber.IsStatus(subscriber.Status(values[0]))) {
		subscriberResponse(w, 400, nil, subscriber.ErrInvalidStatus, "", "")
		return
	}
	page, validPage := queryNumber(params.Get("page"))
	if !validPage {
		page = 1
	}
	limit, validLimit := queryNumber(params.Get("limit"))
	if !validLimit || limit == 0 {
		limit = 20
	}
	query := subscriber.Query{Channel: subscriber.Channel(params.Get("channel")), Status: subscriber.Status(params.Get("status")),
		Page: int(min(21474836, max(1, math.Trunc(page)))), Limit: int(min(100, max(1, math.Trunc(limit))))}
	if topic := params.Get("topic"); topic != "" {
		query.Topic = &topic
	}
	result, err := manager.List(r.Context(), query)
	subscriberResponse(w, 200, result, err, "listFailed", "Failed to list subscribers")
}

func (h handlers) readSubscriber(w http.ResponseWriter, r *http.Request, _ identity, manager *subscriber.Manager) {
	result, err := manager.Get(r.Context(), chi.URLParam(r, "id"))
	subscriberResponse(w, 200, result, err, "readFailed", "Failed to read subscriber")
}

func (h handlers) deleteSubscriber(w http.ResponseWriter, r *http.Request, _ identity, manager *subscriber.Manager) {
	err := manager.Delete(r.Context(), chi.URLParam(r, "id"))
	subscriberResponse(w, 204, nil, err, "deleteFailed", "Failed to delete subscriber")
}

func (h handlers) confirmSubscriber(w http.ResponseWriter, r *http.Request) {
	prepareSubscriberTokenResponse(w)
	result, err := h.subscribers.Confirm(r.Context(), chi.URLParam(r, "token"))
	if errors.Is(err, subscriber.ErrInvalidToken) {
		httpmiddleware.WriteError(w, 404, "subscriber.error.invalidToken", "Invalid or expired confirmation token")
		return
	}
	subscriberResponse(w, 200, result, err, "confirmFailed", "Failed to confirm subscriber")
}

func (h handlers) unsubscribeSubscriber(w http.ResponseWriter, r *http.Request) {
	prepareSubscriberTokenResponse(w)
	result, err := h.subscribers.Unsubscribe(r.Context(), chi.URLParam(r, "token"))
	if errors.Is(err, subscriber.ErrInvalidToken) {
		httpmiddleware.WriteError(w, 404, "subscriber.error.unsubscribeTokenInvalid", "Invalid or expired unsubscribe token")
		return
	}
	subscriberResponse(w, 200, result, err, "unsubscribeFailed", "Failed to unsubscribe")
}

func prepareSubscriberTokenResponse(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

func subscriberResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, subscriber.ErrForbidden):
		httpmiddleware.WriteError(w, 403, "subscriber.error.forbidden", "Admin access required to manage subscribers")
	case errors.Is(err, subscriber.ErrInvalidChannel):
		httpmiddleware.WriteError(w, 400, "subscriber.error.invalidChannel", "channel must be one of: email, sms, webhook")
	case errors.Is(err, subscriber.ErrInvalidAddress):
		httpmiddleware.WriteError(w, 400, "subscriber.error.invalidAddress", "address is not valid for the given channel")
	case errors.Is(err, subscriber.ErrInvalidStatus):
		httpmiddleware.WriteError(w, 400, "subscriber.error.invalidStatus", "status must be one of: pending, confirmed, unsubscribed")
	case errors.Is(err, subscriber.ErrAlreadyExists):
		httpmiddleware.WriteError(w, 409, "subscriber.error.alreadyExists", "A subscription already exists for this channel/address/topic")
	case errors.Is(err, subscriber.ErrUnsubscribed):
		httpmiddleware.WriteError(w, 409, "subscriber.error.alreadyUnsubscribed", "This subscription has been unsubscribed")
	case errors.Is(err, subscriber.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "subscriber.error.notFound", "Subscriber not found")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "subscriber.error."+code, message)
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
