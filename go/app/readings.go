package app

import (
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/readings"
)

var readingsSchema = []string{
	`CREATE TABLE IF NOT EXISTS "readings" (
		"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL, "sensor_id" VARCHAR(120) NOT NULL,
		"metric" VARCHAR(80) NOT NULL, "value" DOUBLE PRECISION NOT NULL, "unit" VARCHAR(40),
		"recorded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "metadata" JSONB
	)`,
	`CREATE INDEX IF NOT EXISTS "readings_owner_sensor_metric_index" ON "readings" ("owner_id","sensor_id","metric")`,
	`CREATE INDEX IF NOT EXISTS "readings_recorded_at_index" ON "readings" ("recorded_at" DESC)`,
	`CREATE INDEX IF NOT EXISTS "readings_owner_metric_recorded_at_index" ON "readings" ("owner_id","metric","recorded_at" DESC)`,
}

func (h handlers) mountReadings(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			readingsResponse(w, http.StatusUnauthorized, nil, readings.ErrOwner)
		})
	}
	r.Post("/readings", require(h.ingestReading))
	r.Post("/readings/bulk", require(h.ingestReadings))
	r.Get("/readings", require(h.listReadings))
}

func (h handlers) ingestReading(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input readings.Input
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.readings.Ingest(r.Context(), viewer.UserID, input)
	readingsResponse(w, http.StatusCreated, result, err)
}

func (h handlers) ingestReadings(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		Readings []readings.Input `json:"readings"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	result, err := h.readings.IngestBulk(r.Context(), viewer.UserID, input.Readings)
	readingsResponse(w, http.StatusCreated, object{"inserted": result}, err)
}

func (h handlers) listReadings(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	query := readings.Query{SensorID: params.Get("sensor_id"), Metric: params.Get("metric"),
		From: params.Get("from"), To: params.Get("to"), Granularity: readings.Granularity(params.Get("granularity"))}
	if params.Has("granularity") && query.Granularity == "" {
		readingsResponse(w, 0, nil, &readings.InputError{Field: "granularity"})
		return
	}
	if params.Has("limit") {
		value, err := strconv.ParseFloat(strings.TrimSpace(params.Get("limit")), 64)
		if err != nil || value < 1 || value > readings.MaxBulk || value != math.Trunc(value) {
			readingsResponse(w, 0, nil, &readings.InputError{Field: "limit"})
			return
		}
		query.Limit = int(value)
	}
	if query.Granularity == "" || query.Granularity == readings.Raw {
		result, err := h.readings.ListRaw(r.Context(), viewer.UserID, query)
		readingsResponse(w, http.StatusOK, result, err)
		return
	}
	result, err := h.readings.ListAggregated(r.Context(), viewer.UserID, query)
	readingsResponse(w, http.StatusOK, result, err)
}

func readingsResponse(w http.ResponseWriter, status int, value any, err error) {
	var validation *readings.InputError
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, readings.ErrOwner):
		httpmiddleware.WriteJSON(w, http.StatusUnauthorized, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
	case errors.As(err, &validation):
		httpmiddleware.WriteJSON(w, http.StatusBadRequest, object{"error": httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"),
			"errors": []object{{"field": validation.Field, "message": "Invalid input", "code": "custom"}}})
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "server.error.internal", "Internal server error.")
	}
}
