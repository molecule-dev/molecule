package app

import (
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type statusField struct {
	name, kind string
	required   bool
	nullable   bool
	options    []string
}

var statusServiceFields = []statusField{
	{name: "name", kind: "string", required: true},
	{name: "url", kind: "url", required: true},
	{name: "method", options: []string{"GET", "HEAD", "POST"}},
	{name: "expectedStatus", kind: "number"},
	{name: "timeoutMs", kind: "number"},
	{name: "intervalMs", kind: "number"},
	{name: "groupName", kind: "string", nullable: true},
	{name: "enabled", kind: "boolean"},
}

var statusIncidentFields = []statusField{
	{name: "title", kind: "string", required: true},
	{name: "description", kind: "string", nullable: true},
	{name: "severity", required: true, options: []string{"minor", "major", "critical"}},
	{name: "status", required: true, options: []string{"investigating", "identified", "monitoring", "resolved"}},
}

var statusNewIncidentFields = slices.Concat(
	[]statusField{{name: "serviceId", kind: "uuid", required: true}},
	statusIncidentFields,
	[]statusField{{name: "autoDetected", kind: "boolean"}, {name: "startedAt", kind: "datetime", required: true}},
)

var statusEditIncidentFields = slices.Concat(statusIncidentFields, []statusField{{name: "resolvedAt", kind: "datetime", nullable: true}})

func statusInput(w http.ResponseWriter, r *http.Request, output any, fields []statusField, create bool) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		return false
	}
	if kind := resourcewire.JSONType(raw); kind != "object" {
		writeStatusValidation(w, ": Invalid input: expected object, received "+kind)
		return false
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(raw, &body); err != nil {
		writeStatusValidation(w, "invalid status page fields")
		return false
	}
	filtered := make(map[string]json.RawMessage, len(fields))
	var issues []string
	for _, field := range fields {
		value, exists := body[field.name]
		if !exists && (!create || !field.required) {
			continue
		}
		value, message := field.validate(value)
		if message != "" {
			issues = append(issues, field.name+": "+message)
		} else {
			filtered[field.name] = value
		}
	}
	if len(issues) != 0 {
		writeStatusValidation(w, strings.Join(issues, ", "))
		return false
	}
	clean, err := json.Marshal(filtered)
	if err != nil || json.Unmarshal(clean, output) != nil {
		writeStatusValidation(w, "invalid status page fields")
		return false
	}
	return true
}

func (field statusField) validate(raw json.RawMessage) (json.RawMessage, string) {
	actual := resourcewire.JSONType(raw)
	if field.nullable && actual == "null" {
		return raw, ""
	}
	if len(field.options) > 0 {
		var value string
		if json.Unmarshal(raw, &value) != nil || !slices.Contains(field.options, value) {
			return nil, `Invalid option: expected one of "` + strings.Join(field.options, `"|"`) + `"`
		}
		return raw, ""
	}
	expected := field.kind
	switch expected {
	case "url", "uuid", "datetime":
		expected = "string"
	}
	if actual != expected {
		return nil, "Invalid input: expected " + expected + ", received " + actual
	}
	switch field.kind {
	case "number":
		var value float64
		if json.Unmarshal(raw, &value) != nil || math.Trunc(value) != value || math.Abs(value) > 1<<53-1 {
			return nil, "Invalid input: expected int, received number"
		}
		return strconv.AppendInt(nil, int64(value), 10), ""
	case "url", "uuid", "datetime":
		var value string
		_ = json.Unmarshal(raw, &value)
		switch field.kind {
		case "url":
			if _, err := uptime.Target(value); err != nil {
				return nil, "Invalid URL"
			}
		case "uuid":
			if !uuid.Valid(value) {
				return nil, "Invalid UUID"
			}
		case "datetime":
			if _, err := time.Parse(time.RFC3339Nano, value); err != nil {
				return nil, "Invalid ISO datetime"
			}
		}
	}
	return raw, ""
}

func writeStatusValidation(w http.ResponseWriter, details string) {
	const key = "status.error.validationFailed"
	message := httpmiddleware.ErrorMessage(w, key, "Validation failed: "+details, map[string]any{"errors": details})
	httpmiddleware.WriteJSON(w, http.StatusBadRequest, httpmiddleware.ErrorBody{Error: message, ErrorKey: key})
}
