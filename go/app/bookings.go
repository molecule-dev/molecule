package app

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/booking"
)

var bookingSchema = []string{
	`CREATE TABLE IF NOT EXISTS "bookings" (
		"id" UUID PRIMARY KEY NOT NULL, "userId" TEXT NOT NULL CHECK (length("userId") > 0),
		"resourceType" TEXT NOT NULL, "resourceId" TEXT NOT NULL,
		"status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','confirmed','cancelled','completed','no-show')),
		"startTime" TIMESTAMPTZ NOT NULL, "endTime" TIMESTAMPTZ NOT NULL, "duration" INTEGER NOT NULL CHECK ("duration" >= 1),
		"notes" TEXT, "metadata" JSONB, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_bookings_userId" ON "bookings" ("userId","startTime" DESC)`,
	`CREATE INDEX IF NOT EXISTS "idx_bookings_resource" ON "bookings" ("resourceType","resourceId","startTime")`,
	`CREATE INDEX IF NOT EXISTS "idx_bookings_status" ON "bookings" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_bookings_startTime" ON "bookings" ("startTime")`,
	`CREATE TABLE IF NOT EXISTS "` + booking.LockTable + `" ("slot" INTEGER PRIMARY KEY NOT NULL)`,
	resourceLockSeed(booking.LockTable),
}

func resourceLockSeed(table string) string {
	rows := make([]string, resourcewire.LockShardCount)
	for slot := range rows {
		rows[slot] = "(" + strconv.Itoa(slot) + ")"
	}
	return `INSERT INTO "` + table + `" ("slot") VALUES ` + strings.Join(rows, ",") + ` ON CONFLICT ("slot") DO NOTHING`
}

func (h handlers) mountBookings(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			w.Header().Set("Cache-Control", "no-store")
			next(w, r, viewer)
		}, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "booking.error.unauthorized", "Unauthorized")
		})
	}
	r.Get("/bookings/availability/{resourceType}/{resourceId}", require(h.bookingAvailability))
	r.Post("/bookings", require(h.createBooking))
	r.Get("/bookings", require(h.listBookings))
	r.Get("/bookings/{id}", require(h.readBooking))
	r.Put("/bookings/{id}/reschedule", require(h.rescheduleBooking))
	r.Post("/bookings/{id}/cancel", require(h.transitionBooking(booking.Cancelled, "cancel", "Cancel", "cancelled")))
	r.Post("/bookings/{id}/confirm", require(h.transitionBooking(booking.Confirmed, "confirm", "Confirm", "confirmed")))
	r.Post("/bookings/{id}/complete", require(h.transitionBooking(booking.Completed, "complete", "Complete", "completed")))
}

func (h handlers) bookingAvailability(w http.ResponseWriter, r *http.Request, _ identity) {
	query := r.URL.Query()
	duration, _ := decimalPrefix(query.Get("duration"))
	result, err := h.bookings.Availability(r.Context(), chi.URLParam(r, "resourceType"), chi.URLParam(r, "resourceId"), query.Get("date"), int(duration))
	bookingResponse(w, http.StatusOK, result, err, "availabilityFailed", "Failed to check availability")
}

func (h handlers) createBooking(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input booking.Create
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.bookings.Create(r.Context(), viewer.UserID, input)
	bookingResponse(w, http.StatusCreated, result, err, "createFailed", "Failed to create booking")
}

func (h handlers) listBookings(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	page, _ := decimalPrefix(params.Get("page"))
	limit, _ := decimalPrefix(params.Get("limit"))
	input := booking.Query{Page: int(page), Limit: int(limit), Status: booking.Status(params.Get("status")), From: params.Get("from"), To: params.Get("to")}
	result, err := h.bookings.List(r.Context(), viewer.UserID, input)
	bookingResponse(w, http.StatusOK, result, err, "listFailed", "Failed to list bookings")
}

func (h handlers) readBooking(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.bookings.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	bookingResponse(w, http.StatusOK, result, err, "getFailed", "Failed to get booking")
}

func (h handlers) rescheduleBooking(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input booking.Reschedule
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.bookings.Reschedule(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	if bookingTransitionError(w, err, "Reschedule", "rescheduled") {
		return
	}
	bookingResponse(w, http.StatusOK, result, err, "rescheduleFailed", "Failed to reschedule booking")
}

func (h handlers) transitionBooking(next booking.Status, action, errorKey, state string) authenticatedHandler {
	return func(w http.ResponseWriter, r *http.Request, viewer identity) {
		var input struct {
			Reason string `json:"reason"`
		}
		if next == booking.Cancelled && r.ContentLength != 0 && !httpmiddleware.ParseJSON(r, w, &input) {
			return
		}
		result, err := h.bookings.Transition(r.Context(), viewer.UserID, chi.URLParam(r, "id"), next, input.Reason)
		if bookingTransitionError(w, err, errorKey, state) {
			return
		}
		bookingResponse(w, http.StatusOK, result, err, action+"Failed", "Failed to "+action+" booking")
	}
}

func bookingTransitionError(w http.ResponseWriter, err error, action, state string) bool {
	var transition *booking.TransitionError
	if !errors.As(err, &transition) {
		return false
	}
	key := "booking.error.cannot" + action
	message := fmt.Sprintf("Booking cannot be %s from '%s' status", state, transition.Status)
	message = httpmiddleware.ErrorMessage(w, key, message, map[string]any{"status": string(transition.Status)})
	httpmiddleware.WriteJSON(w, http.StatusConflict, httpmiddleware.ErrorBody{Error: message, ErrorKey: key})
	return true
}

func bookingResponse(w http.ResponseWriter, status int, value any, err error, key, message string) {
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, booking.ErrNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "booking.error.notFound", "Booking not found")
	case errors.Is(err, booking.ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "booking.error.forbidden", "You do not have access to this booking")
	case errors.Is(err, booking.ErrConflict):
		httpmiddleware.WriteError(w, http.StatusConflict, "booking.error.conflict", "The requested time slot is not available")
	case errors.Is(err, booking.ErrRequired):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "booking.error.fieldsRequired", "resourceType, resourceId, startTime, and duration are required")
	case errors.Is(err, booking.ErrDuration):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "booking.error.invalidDuration", "Duration must be a positive number of minutes within the supported date range")
	case errors.Is(err, booking.ErrStartTime):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "booking.error.startTimeRequired", "startTime is required for rescheduling")
	case errors.Is(err, booking.ErrDateRequired):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "booking.error.dateRequired", `Query parameter "date" is required`)
	case errors.Is(err, booking.ErrDate):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "booking.error.invalidDate", "Invalid booking date")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "booking.error."+key, message)
	}
}
