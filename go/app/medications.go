package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	requestvalidation "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/resources/medication"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func medicationSchema(pool database.Pool) []string {
	idDefault := generatedUUIDDefault(pool)
	return []string{
		`CREATE TABLE IF NOT EXISTS "medications" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "owner_id" UUID NOT NULL, "name" VARCHAR(255) NOT NULL, "generic_name" VARCHAR(255),
		"dosage" VARCHAR(80) NOT NULL, "unit" VARCHAR(40),
		"frequency" VARCHAR(40) NOT NULL DEFAULT 'daily'
			CHECK ("frequency" IN ('once','daily','twice_daily','three_times_daily','four_times_daily','as_needed','weekly','custom')),
		"times_of_day" JSONB NOT NULL DEFAULT '[]', "start_date" DATE, "end_date" DATE, "notes" TEXT, "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "medications_owner_id_index" ON "medications" ("owner_id")`,
		`CREATE INDEX IF NOT EXISTS "medications_is_active_index" ON "medications" ("is_active")`,
		`CREATE TABLE IF NOT EXISTS "medication_logs" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "medication_id" UUID NOT NULL REFERENCES "medications" ("id") ON DELETE CASCADE,
		"owner_id" UUID NOT NULL, "taken_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"status" VARCHAR(20) NOT NULL DEFAULT 'taken' CHECK ("status" IN ('taken','skipped','late','missed')),
		"notes" TEXT, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "medication_logs_medication_id_index" ON "medication_logs" ("medication_id")`,
		`CREATE INDEX IF NOT EXISTS "medication_logs_owner_taken_at_index" ON "medication_logs" ("owner_id","taken_at" DESC)`,
	}
}

func (h handlers) mountMedications(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			medicationResponse(w, 0, nil, medication.ErrOwner)
		})
	}
	r.Get("/medications", require(h.listMedications))
	r.Post("/medications", require(h.createMedication))
	r.Get("/medications/adherence", require(h.medicationAdherence))
	r.Get("/medications/{id}", require(h.readMedication))
	r.Put("/medications/{id}", require(h.updateMedication))
	r.Delete("/medications/{id}", require(h.deleteMedication))
	r.Get("/medications/{id}/logs", require(h.medicationLogs))
	r.Post("/medications/{id}/logs", require(h.createMedicationLog))
}

func (h handlers) listMedications(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.medications.List(r.Context(), viewer.UserID, true)
	response := make([]medicationSchedule, len(result))
	for i, schedule := range result {
		response[i] = scheduleResponse(schedule)
	}
	medicationResponse(w, http.StatusOK, response, err)
}

func (h handlers) createMedication(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := parseMedicationSchedule(w, r, true)
	if !ok {
		return
	}
	result, err := h.medications.Create(r.Context(), viewer.UserID, input)
	medicationResponse(w, http.StatusCreated, scheduleResponse(result), err)
}

func (h handlers) readMedication(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.medications.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	medicationResponse(w, http.StatusOK, scheduleResponse(result), err)
}

func (h handlers) updateMedication(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := parseMedicationSchedule(w, r, false)
	if !ok {
		return
	}
	result, err := h.medications.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	medicationResponse(w, http.StatusOK, scheduleResponse(result), err)
}

type medicationSchedule struct {
	medication.Medication
	StartDate *string `json:"start_date"`
	EndDate   *string `json:"end_date"`
}

func scheduleResponse(value medication.Medication) medicationSchedule {
	return medicationSchedule{
		Medication: value,
		StartDate:  medicationWireDate(value.StartDate),
		EndDate:    medicationWireDate(value.EndDate),
	}
}

// The published API emits a JavaScript Date for a SQL calendar date.
func medicationWireDate(date *string) *string {
	if date == nil {
		return nil
	}
	value := *date + "T00:00:00.000Z"
	return &value
}

func parseMedicationSchedule(w http.ResponseWriter, r *http.Request, create bool) (medication.Input, bool) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		return medication.Input{}, false
	}
	input, issues := medication.DecodeSchedule(raw, create)
	if len(issues) != 0 {
		requestvalidation.WriteFailure(w, requestvalidation.Options{}, issues)
		return medication.Input{}, false
	}
	return input, true
}

func (h handlers) deleteMedication(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.medications.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	medicationResponse(w, http.StatusNoContent, nil, err)
}

func (h handlers) medicationLogs(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	result, err := h.medications.Logs(r.Context(), viewer.UserID, chi.URLParam(r, "id"),
		medication.Window{From: medicationLogBound(params, "from"), To: medicationLogBound(params, "to")})
	medicationResponse(w, http.StatusOK, result, err)
}

func medicationLogBound(params url.Values, key string) string {
	if values := params[key]; len(values) == 1 {
		return values[0]
	}
	return ""
}

func (h handlers) createMedicationLog(w http.ResponseWriter, r *http.Request, viewer identity) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		return
	}
	input, issues := medication.DecodeLog(raw)
	if len(issues) != 0 {
		requestvalidation.WriteFailure(w, requestvalidation.Options{}, issues)
		return
	}
	result, err := h.medications.Log(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	medicationResponse(w, http.StatusCreated, result, err)
}

func (h handlers) medicationAdherence(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	result, err := h.medications.Adherence(r.Context(), viewer.UserID, medication.Window{From: params.Get("from"), To: params.Get("to")})
	medicationResponse(w, http.StatusOK, result, err)
}

func medicationResponse(w http.ResponseWriter, status int, value any, err error) {
	var invalid *medication.InputError
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, medication.ErrOwner):
		httpmiddleware.WriteJSON(w, http.StatusUnauthorized, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
	case errors.Is(err, medication.ErrNotFound):
		httpmiddleware.WriteJSON(w, http.StatusNotFound, object{"error": httpmiddleware.ErrorMessage(w, "medication.notFound", "Medication not found")})
	case errors.As(err, &invalid):
		requestvalidation.WriteFailure(w, requestvalidation.Options{}, []validation.Issue{{Field: invalid.Field, Message: "Invalid input", Code: "custom"}})
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "server.error.internal", "Internal server error.")
	}
}
