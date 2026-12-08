package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/statuspage"
)

var statusPageSchema = []string{
	`CREATE TABLE IF NOT EXISTS "services" (
		"id" UUID PRIMARY KEY NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		"name" VARCHAR(255) NOT NULL, "url" TEXT NOT NULL, "method" VARCHAR(10) NOT NULL DEFAULT 'GET' CHECK ("method" IN ('GET','HEAD','POST')),
		"expectedStatus" INTEGER NOT NULL DEFAULT 200, "timeoutMs" INTEGER NOT NULL DEFAULT 10000,
		"intervalMs" INTEGER NOT NULL DEFAULT 60000, "groupName" VARCHAR(255), "enabled" BOOLEAN NOT NULL DEFAULT TRUE
	)`,
	`CREATE TABLE IF NOT EXISTS "checks" (
		"id" UUID PRIMARY KEY NOT NULL, "serviceId" UUID NOT NULL REFERENCES "services" ("id") ON DELETE CASCADE,
		"status" VARCHAR(20) NOT NULL CHECK ("status" IN ('up','down','degraded')), "httpStatus" INTEGER,
		"latencyMs" INTEGER CHECK ("latencyMs" >= 0), "error" TEXT, "checkedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "incidents" (
		"id" UUID PRIMARY KEY NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		"serviceId" UUID NOT NULL REFERENCES "services" ("id") ON DELETE CASCADE, "title" VARCHAR(500) NOT NULL,
		"description" TEXT, "severity" VARCHAR(20) NOT NULL CHECK ("severity" IN ('minor','major','critical')),
		"status" VARCHAR(20) NOT NULL CHECK ("status" IN ('investigating','identified','monitoring','resolved')),
		"autoDetected" BOOLEAN NOT NULL DEFAULT FALSE, "startedAt" TIMESTAMPTZ NOT NULL, "resolvedAt" TIMESTAMPTZ
	)`,
	`CREATE TABLE IF NOT EXISTS "uptimeWindows" (
		"id" UUID PRIMARY KEY NOT NULL, "serviceId" UUID NOT NULL REFERENCES "services" ("id") ON DELETE CASCADE,
		"window" VARCHAR(10) NOT NULL CHECK ("window" IN ('1h','24h','7d','30d','90d')),
		"uptimePct" NUMERIC(6,3) NOT NULL CHECK ("uptimePct" BETWEEN 0 AND 100),
		"totalChecks" INTEGER NOT NULL CHECK ("totalChecks" >= 0),
		"upChecks" INTEGER NOT NULL CHECK ("upChecks" BETWEEN 0 AND "totalChecks"),
		"avgLatencyMs" NUMERIC(10,2) NOT NULL CHECK ("avgLatencyMs" >= 0)
	)`,
	`CREATE INDEX IF NOT EXISTS "services_name_index" ON "services" ("name")`,
	`CREATE INDEX IF NOT EXISTS "services_enabled_index" ON "services" ("enabled")`,
	`CREATE INDEX IF NOT EXISTS "checks_checkedAt_index" ON "checks" ("checkedAt")`,
	`CREATE INDEX IF NOT EXISTS "checks_serviceId_checkedAt_index" ON "checks" ("serviceId", "checkedAt" DESC)`,
	`CREATE INDEX IF NOT EXISTS "incidents_serviceId_index" ON "incidents" ("serviceId")`,
	`CREATE INDEX IF NOT EXISTS "incidents_status_index" ON "incidents" ("status")`,
	`CREATE INDEX IF NOT EXISTS "incidents_startedAt_index" ON "incidents" ("startedAt" DESC)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "uptimeWindows_serviceId_window_index" ON "uptimeWindows" ("serviceId", "window")`,
}

type statusPageEditor func(http.ResponseWriter, *http.Request, *statuspage.Editor)

func (h handlers) statusEditor(next statusPageEditor) http.HandlerFunc {
	return h.auth.require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
		editor, err := h.statusPage.SessionEditor(r.Context(), viewer.Claims)
		if err != nil {
			statusResponse(w, 403, nil, err, "", "")
			return
		}
		next(w, r, editor)
	})
}

func (h handlers) mountStatusPage(r chi.Router) {
	r.Get("/status", h.healthStatusPage)
	r.Get("/status/services", h.listStatusServices)
	r.Get("/status/services/{id}", h.readStatusService)
	r.Get("/status/incidents", h.listStatusIncidents)
	r.Get("/status/uptime", h.listStatusWindows)
	r.Post("/status/services", h.statusEditor(h.createStatusService))
	r.Patch("/status/services/{id}", h.statusEditor(h.updateStatusService))
	r.Delete("/status/services/{id}", h.statusEditor(h.deleteStatusService))
	r.Post("/status/incidents", h.statusEditor(h.createStatusIncident))
	r.Patch("/status/incidents/{id}", h.statusEditor(h.updateStatusIncident))
}

func (h handlers) healthStatusPage(w http.ResponseWriter, r *http.Request) {
	health, err := h.statusPage.Health(r.Context())
	statusResponse(w, 200, health, err, "getStatusFailed", "Failed to fetch system status.")
}

func (h handlers) listStatusServices(w http.ResponseWriter, r *http.Request) {
	services, err := h.statusPage.ListServices(r.Context())
	statusResponse(w, 200, services, err, "listServicesFailed", "Failed to list services.")
}

func (h handlers) readStatusService(w http.ResponseWriter, r *http.Request) {
	service, err := h.statusPage.Service(r.Context(), chi.URLParam(r, "id"))
	statusResponse(w, 200, object{"props": service}, err, "getServiceFailed", "Failed to fetch service.")
}

func (h handlers) listStatusIncidents(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	limit, _ := queryNumber(query.Get("limit"))
	offset, _ := queryNumber(query.Get("offset"))
	if limit == 0 {
		limit = 50
	}
	items, err := h.statusPage.Incidents(r.Context(), query.Get("status"),
		int(min(1000, max(1, math.Trunc(limit)))), int(min(2147483647, max(0, math.Trunc(offset)))))
	statusResponse(w, 200, items, err, "listIncidentsFailed", "Failed to list incidents.")
}

func (h handlers) listStatusWindows(w http.ResponseWriter, r *http.Request) {
	windows, err := h.statusPage.Windows(r.Context(), r.URL.Query().Get("serviceId"))
	statusResponse(w, 200, windows, err, "getUptimeFailed", "Failed to fetch uptime data.")
}

func (h handlers) createStatusService(w http.ResponseWriter, r *http.Request, editor *statuspage.Editor) {
	var input statuspage.ServiceInput
	if !statusInput(w, r, &input) {
		return
	}
	result, err := editor.CreateService(r.Context(), input)
	h.statusEvent(err, "service.created", analytics.Properties{"serviceId": result.ID})
	statusResponse(w, 201, object{"props": result}, err, "createServiceFailed", "Failed to create service.")
}

func (h handlers) updateStatusService(w http.ResponseWriter, r *http.Request, editor *statuspage.Editor) {
	var input statuspage.ServiceInput
	if !statusInput(w, r, &input) {
		return
	}
	result, err := editor.UpdateService(r.Context(), chi.URLParam(r, "id"), input)
	h.statusEvent(err, "service.updated", analytics.Properties{"serviceId": result.ID})
	statusResponse(w, 200, object{"props": result}, err, "updateServiceFailed", "Failed to update service.")
}

func (h handlers) deleteStatusService(w http.ResponseWriter, r *http.Request, editor *statuspage.Editor) {
	id := chi.URLParam(r, "id")
	err := editor.DeleteService(r.Context(), id)
	h.statusEvent(err, "service.deleted", analytics.Properties{"serviceId": id})
	statusResponse(w, 200, object{"props": object{"id": id}}, err, "deleteServiceFailed", "Failed to delete service.")
}

func (h handlers) createStatusIncident(w http.ResponseWriter, r *http.Request, editor *statuspage.Editor) {
	var input statuspage.IncidentInput
	if !statusInput(w, r, &input) {
		return
	}
	result, err := editor.CreateIncident(r.Context(), input)
	h.statusEvent(err, "incident.created", analytics.Properties{"incidentId": result.ID, "serviceId": result.ServiceID})
	statusResponse(w, 201, object{"props": result}, err, "createIncidentFailed", "Failed to create incident.")
}

func (h handlers) updateStatusIncident(w http.ResponseWriter, r *http.Request, editor *statuspage.Editor) {
	var input statuspage.IncidentInput
	if !statusInput(w, r, &input) {
		return
	}
	result, err := editor.UpdateIncident(r.Context(), chi.URLParam(r, "id"), input)
	properties := analytics.Properties{"incidentId": result.ID}
	if input.Status != nil {
		properties["status"] = *input.Status
	}
	h.statusEvent(err, "incident.updated", properties)
	statusResponse(w, 200, object{"props": result}, err, "updateIncidentFailed", "Failed to update incident.")
}

func (h handlers) statusEvent(err error, name string, properties analytics.Properties) {
	if err == nil && h.resourceEvents != nil {
		h.resourceEvents.Record(analytics.Event{Name: name, Properties: properties})
	}
}

func statusInput(w http.ResponseWriter, r *http.Request, output any) bool {
	var body json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return false
	}
	if err := json.Unmarshal(body, output); err != nil {
		statusResponse(w, 400, nil, statuspage.ErrInvalid, "", "")
		return false
	}
	return true
}

func statusResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, statuspage.ErrForbidden):
		httpmiddleware.WriteError(w, 403, "status.error.forbidden", "Permission required to manage the status page")
	case errors.Is(err, statuspage.ErrServiceNotFound):
		httpmiddleware.WriteError(w, 404, "status.error.serviceNotFound", "Service not found.")
	case errors.Is(err, statuspage.ErrIncidentMissing):
		httpmiddleware.WriteError(w, 404, "status.error.incidentNotFound", "Incident not found.")
	case errors.Is(err, statuspage.ErrInvalid):
		const key = "status.error.validationFailed"
		message := httpmiddleware.ErrorMessage(w, key, "Validation failed.", map[string]any{"errors": "invalid status page fields"})
		httpmiddleware.WriteJSON(w, 400, httpmiddleware.ErrorBody{Error: message, ErrorKey: key})
	case err != nil:
		httpmiddleware.WriteError(w, 500, "status.error."+code, message)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
