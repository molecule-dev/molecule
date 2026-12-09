package app

import (
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	validationmiddleware "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/resources/readings"
	"github.com/molecule-dev/molecule/go/utilities/validation"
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
	r.Post("/readings", validatedResourceBody(require, readings.DecodeInput, h.ingestReading))
	r.Post("/readings/bulk", validatedResourceBody(require, readings.DecodeBulk, h.ingestReadings))
	r.Get("/readings", func(w http.ResponseWriter, r *http.Request) {
		query, issues := readings.DecodeQuery(r.URL.Query())
		if len(issues) != 0 {
			validationmiddleware.WriteFailure(w, validationmiddleware.Options{}, issues)
			return
		}
		require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			h.listReadings(w, r, viewer, query)
		})(w, r)
	})
}

func (h handlers) ingestReading(w http.ResponseWriter, r *http.Request, viewer identity, input readings.Input) {
	result, err := h.readings.Ingest(r.Context(), viewer.UserID, input)
	readingsResponse(w, http.StatusCreated, result, err)
}

func (h handlers) ingestReadings(w http.ResponseWriter, r *http.Request, viewer identity, input []readings.Input) {
	result, err := h.readings.IngestBulk(r.Context(), viewer.UserID, input)
	readingsResponse(w, http.StatusCreated, object{"inserted": result}, err)
}

func (h handlers) listReadings(w http.ResponseWriter, r *http.Request, viewer identity, query readings.Query) {
	if query.Granularity == "" || query.Granularity == readings.Raw {
		result, err := h.readings.ListRaw(r.Context(), viewer.UserID, query)
		readingsResponse(w, http.StatusOK, result, err)
		return
	}
	result, err := h.readings.ListAggregated(r.Context(), viewer.UserID, query)
	readingsResponse(w, http.StatusOK, result, err)
}

func readingsResponse(w http.ResponseWriter, status int, value any, err error) {
	var invalid *readings.InputError
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, readings.ErrOwner):
		httpmiddleware.WriteJSON(w, http.StatusUnauthorized, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
	case errors.As(err, &invalid):
		validationmiddleware.WriteFailure(w, validationmiddleware.Options{}, []validation.Issue{{Field: invalid.Field, Message: "Invalid input", Code: "custom"}})
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "server.error.internal", "Internal server error.")
	}
}
