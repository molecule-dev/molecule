package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/firmware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var firmwareSchema = []string{
	`CREATE TABLE IF NOT EXISTS "firmware_versions" (
		"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL, "version" TEXT NOT NULL, "device_type" TEXT NOT NULL,
		"release_notes" TEXT NOT NULL DEFAULT '', "download_url" TEXT, "checksum" TEXT,
		"file_size" BIGINT NOT NULL DEFAULT 0 CHECK ("file_size" >= 0),
		"status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft','published','deprecated')),
		"released_at" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_firmware_versions_owner_status" ON "firmware_versions" ("owner_id","status")`,
	`CREATE INDEX IF NOT EXISTS "idx_firmware_versions_owner_device_type" ON "firmware_versions" ("owner_id","device_type")`,
	`CREATE TABLE IF NOT EXISTS "firmware_rollouts" (
		"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL,
		"firmware_id" UUID NOT NULL REFERENCES "firmware_versions" ("id"), "fleet_id" UUID, "device_ids" JSONB NOT NULL DEFAULT '[]',
		"strategy" TEXT NOT NULL DEFAULT 'immediate' CHECK ("strategy" IN ('immediate','canary','gradual')),
		"status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('pending','active','completed','failed','canceled')),
		"target_count" INTEGER NOT NULL DEFAULT 0 CHECK ("target_count" >= 0),
		"completed_count" INTEGER NOT NULL DEFAULT 0 CHECK ("completed_count" >= 0), "failed_count" INTEGER NOT NULL DEFAULT 0 CHECK ("failed_count" >= 0),
		"progress_percent" INTEGER NOT NULL DEFAULT 0 CHECK ("progress_percent" BETWEEN 0 AND 100),
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_firmware_rollouts_owner_status" ON "firmware_rollouts" ("owner_id","status")`,
	`CREATE INDEX IF NOT EXISTS "idx_firmware_rollouts_firmware" ON "firmware_rollouts" ("firmware_id")`,
	`CREATE TABLE IF NOT EXISTS "firmware_update_tasks" (
		"id" UUID PRIMARY KEY NOT NULL, "rollout_id" UUID NOT NULL REFERENCES "firmware_rollouts" ("id"),
		"firmware_id" UUID NOT NULL REFERENCES "firmware_versions" ("id"), "device_id" UUID NOT NULL,
		"status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','in_progress','completed','failed')),
		"error_message" TEXT, "completed_at" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_firmware_tasks_rollout_device" ON "firmware_update_tasks" ("rollout_id","device_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_firmware_tasks_firmware" ON "firmware_update_tasks" ("firmware_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_firmware_tasks_device" ON "firmware_update_tasks" ("device_id")`,
}

func (h handlers) mountFirmware(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			firmwareError(w, http.StatusUnauthorized, "auth.unauthorized", "Unauthorized")
		})
	}
	r.Get("/firmware", require(h.listFirmware))
	r.Post("/firmware", require(h.createFirmware))
	r.Get("/firmware/{id}", require(h.readFirmware))
	r.Put("/firmware/{id}", require(h.updateFirmware))
	r.Post("/firmware/{id}/publish", require(h.publishFirmware))
	r.Get("/firmware/rollouts/list", require(h.listFirmwareRollouts))
	r.Post("/firmware/rollouts", require(h.createFirmwareRollout))
	reportStatus := h.limiter.wrap("firmware:device-status", 60, h.updateFirmwareTask)
	r.Post("/firmware/rollouts/{rolloutId}/devices/{deviceId}/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		reportStatus(w, r)
	})
}

func firmwareOptions(r *http.Request) (firmware.ListOptions, error) {
	query := r.URL.Query()
	result := firmware.ListOptions{DeviceType: query.Get("device_type"), Status: query.Get("status"), FirmwareID: query.Get("firmware_id")}
	if query.Has("status") && result.Status == "" {
		return firmware.ListOptions{}, &firmware.FieldError{Field: "status"}
	}
	for _, option := range []struct {
		name string
		dest *int64
	}{{"page", &result.Page}, {"limit", &result.Limit}} {
		values, present := query[option.name]
		if !present {
			continue
		}
		value := validation.QueryNumber(strings.Join(values, ","))
		if value < 1 || value > (1<<53)-1 || value != math.Trunc(value) {
			return firmware.ListOptions{}, &firmware.FieldError{Field: option.name}
		}
		*option.dest = int64(value)
	}
	return result, nil
}

func (h handlers) listFirmware(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, err := firmwareOptions(r)
	if err != nil {
		firmwareResponse(w, 0, nil, err)
		return
	}
	result, err := h.firmware.ListVersions(r.Context(), viewer.UserID, input)
	firmwareResponse(w, http.StatusOK, result, err)
}

func (h handlers) readFirmware(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.firmware.ReadVersion(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	firmwareResponse(w, http.StatusOK, result, err)
}

func (h handlers) createFirmware(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input firmware.CreateVersion
	if !parseFirmware(w, r, &input) {
		return
	}
	result, err := h.firmware.CreateVersion(r.Context(), viewer.UserID, input)
	firmwareResponse(w, http.StatusCreated, result, err)
}

func (h handlers) updateFirmware(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input firmware.UpdateVersion
	if !parseFirmware(w, r, &input) {
		return
	}
	result, err := h.firmware.UpdateVersion(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	firmwareResponse(w, http.StatusOK, result, err)
}

func (h handlers) publishFirmware(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.firmware.PublishVersion(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	firmwareResponse(w, http.StatusOK, result, err)
}

func (h handlers) listFirmwareRollouts(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, err := firmwareOptions(r)
	if err != nil {
		firmwareResponse(w, 0, nil, err)
		return
	}
	result, err := h.firmware.ListRollouts(r.Context(), viewer.UserID, input)
	firmwareResponse(w, http.StatusOK, result, err)
}

func (h handlers) createFirmwareRollout(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input firmware.CreateRollout
	if !parseFirmware(w, r, &input) {
		return
	}
	result, err := h.firmware.CreateRollout(r.Context(), viewer.UserID, input)
	firmwareResponse(w, http.StatusCreated, result, err)
}

func (h handlers) updateFirmwareTask(w http.ResponseWriter, r *http.Request) {
	if h.firmwareDeviceAuth == nil {
		firmwareError(w, http.StatusUnauthorized, "devices.invalidToken", "Invalid device token.")
		return
	}
	device, err := h.firmwareDeviceAuth(r)
	if err != nil || !isID(device.OwnerID) || !isID(device.DeviceID) {
		firmwareError(w, http.StatusUnauthorized, "devices.invalidToken", "Invalid device token.")
		return
	}
	if chi.URLParam(r, "deviceId") != device.DeviceID {
		firmwareError(w, http.StatusForbidden, "devices.tokenMismatch", "Token does not match device.")
		return
	}
	var input firmware.StatusInput
	if !parseFirmware(w, r, &input) {
		return
	}
	err = h.firmware.RecordStatus(r.Context(), device, chi.URLParam(r, "rolloutId"), input)
	firmwareResponse(w, http.StatusOK, object{"ok": true}, err)
}

func parseFirmware(w http.ResponseWriter, r *http.Request, input any) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return false
	}
	if err := json.Unmarshal(raw, input); err != nil {
		var field *json.UnmarshalTypeError
		if errors.As(err, &field) {
			err = &firmware.FieldError{Field: field.Field}
		}
		firmwareResponse(w, 0, nil, err)
		return false
	}
	return true
}

func firmwareError(w http.ResponseWriter, status int, key, fallback string) {
	httpmiddleware.WriteJSON(w, status, object{"error": httpmiddleware.ErrorMessage(w, key, fallback)})
}

func firmwareResponse(w http.ResponseWriter, status int, value any, err error) {
	var invalid *firmware.FieldError
	switch {
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, firmware.ErrNotFound):
		firmwareError(w, http.StatusNotFound, "firmware.notFound", "Firmware version not found.")
	case errors.Is(err, firmware.ErrNotPublished):
		firmwareError(w, http.StatusBadRequest, "firmware.notPublished", "Firmware must be published before rollout.")
	case errors.Is(err, firmware.ErrTargets):
		firmwareError(w, http.StatusBadRequest, "firmware.rolloutTargetsRequired", "At least one owned device id or a fleet with members is required.")
	case errors.Is(err, firmware.ErrTaskNotFound):
		firmwareError(w, http.StatusNotFound, "firmware.taskNotFound", "Firmware update task not found.")
	case errors.As(err, &invalid):
		httpmiddleware.WriteJSON(w, http.StatusBadRequest, object{"error": httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"),
			"errors": []object{{"field": invalid.Field, "message": "Invalid input", "code": "custom"}}})
	default:
		firmwareError(w, http.StatusInternalServerError, "errors.internalServer", "Internal server error")
	}
}
