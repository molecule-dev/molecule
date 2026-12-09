package firmware

import (
	"bytes"
	"encoding/json"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type firmwareField struct {
	name     string
	required bool
	nullable bool
	minimum  int
	choices  []string
}

var versionFieldsSchema = []firmwareField{
	{name: "release_notes"},
	{name: "download_url", nullable: true},
	{name: "checksum", nullable: true},
	{name: "file_size"},
}

var versionStatusValues = []string{"draft", "published", "deprecated"}

// DecodeCreate validates the public create body and strips unknown fields.
func DecodeCreate(raw json.RawMessage) (CreateVersion, []validation.Issue) {
	fields := []firmwareField{
		{name: "version", required: true, minimum: 1},
		{name: "device_type", required: true, minimum: 1},
	}
	return decodeBody[CreateVersion](raw, append(fields, versionFieldsSchema...))
}

// DecodeUpdate validates a firmware patch, including explicit nullable fields.
func DecodeUpdate(raw json.RawMessage) (UpdateVersion, []validation.Issue) {
	fields := append(slices.Clone(versionFieldsSchema),
		firmwareField{name: "status", choices: versionStatusValues})
	return decodeBody[UpdateVersion](raw, fields)
}

// DecodeRollout validates a rollout before the service checks device ownership.
func DecodeRollout(raw json.RawMessage) (CreateRollout, []validation.Issue) {
	return decodeBody[CreateRollout](raw, []firmwareField{
		{name: "firmware_id", required: true, minimum: 1},
		{name: "device_ids"},
		{name: "fleet_id", nullable: true},
		{name: "strategy", choices: []string{"immediate", "canary", "gradual"}},
	})
}

// DecodeStatus validates a device's rollout status report.
func DecodeStatus(raw json.RawMessage) (StatusInput, []validation.Issue) {
	return decodeBody[StatusInput](raw, []firmwareField{
		{name: "status", required: true, choices: []string{"pending", "in_progress", "completed", "failed"}},
		{name: "error_message", nullable: true},
	})
}

// DecodeVersionsQuery validates the firmware-version list query.
func DecodeVersionsQuery(query url.Values) (ListOptions, []validation.Issue) {
	return decodeList(query, "device_type", versionStatusValues)
}

// DecodeRolloutsQuery validates the firmware-rollout list query.
func DecodeRolloutsQuery(query url.Values) (ListOptions, []validation.Issue) {
	return decodeList(query, "firmware_id", []string{"pending", "active", "completed", "failed", "canceled"})
}

func decodeList(query url.Values, filter string, statuses []string) (ListOptions, []validation.Issue) {
	result := ListOptions{Page: 1, Limit: 50}
	var issues []validation.Issue
	if filters := query[filter]; len(filters) != 0 {
		if len(filters) != 1 {
			issues = append(issues, unexpectedType(filter, "string", json.RawMessage("[]")))
		} else if filter == "device_type" {
			result.DeviceType = filters[0]
		} else {
			result.FirmwareID = filters[0]
		}
	}
	if statusesQuery, ok := query["status"]; ok {
		if len(statusesQuery) != 1 || !slices.Contains(statuses, statusesQuery[0]) {
			issues = append(issues, invalidOption("status", statuses))
		} else {
			result.Status = statusesQuery[0]
		}
	}
	for _, entry := range []struct {
		name   string
		target *int64
		limit  int
	}{{"page", &result.Page, 0}, {"limit", &result.Limit, 500}} {
		if rawValues, ok := query[entry.name]; ok {
			value, errors := validation.BoundedInteger(entry.name, validation.QueryNumber(strings.Join(rawValues, ",")),
				validation.IntegerBounds{ExclusiveMin: true, Max: entry.limit})
			*entry.target = int64(value)
			issues = append(issues, errors...)
		}
	}
	return result, issues
}

func decodeBody[T any](raw json.RawMessage, fields []firmwareField) (T, []validation.Issue) {
	var result T
	var source map[string]json.RawMessage
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &source) != nil {
		return result, []validation.Issue{unexpectedType("", "object", raw)}
	}
	var issues []validation.Issue
	values := make(map[string]json.RawMessage, len(fields))
	for _, field := range fields {
		raw := source[field.name]
		if raw == nil && !field.required {
			continue
		}
		value, failures := fieldValue(raw, field)
		issues = append(issues, failures...)
		values[field.name] = value
	}
	if len(issues) != 0 {
		return result, issues
	}
	input, err := json.Marshal(values)
	if err != nil || json.Unmarshal(input, &result) != nil {
		return result, []validation.Issue{{Code: "custom", Message: "Invalid firmware input"}}
	}
	return result, nil
}

func fieldValue(raw json.RawMessage, field firmwareField) (json.RawMessage, []validation.Issue) {
	if field.nullable && validation.JSONType(raw) == "null" {
		return raw, nil
	}
	switch {
	case field.name == "file_size":
		size, issues := validation.BoundedInteger(field.name, sizeNumber(raw), validation.IntegerBounds{})
		return json.RawMessage(strconv.Itoa(size)), issues
	case field.name == "device_ids":
		var devices []json.RawMessage
		if validation.JSONType(raw) != "array" || json.Unmarshal(raw, &devices) != nil {
			return raw, []validation.Issue{unexpectedType(field.name, "array", raw)}
		}
		var issues []validation.Issue
		for index, device := range devices {
			_, failures := validation.StringField(device, field.name+"."+strconv.Itoa(index), 0, -1)
			issues = append(issues, failures...)
		}
		return raw, issues
	case len(field.choices) != 0:
		var value string
		if json.Unmarshal(raw, &value) == nil && slices.Contains(field.choices, value) {
			return raw, nil
		}
		return raw, []validation.Issue{invalidOption(field.name, field.choices)}
	default:
		value, issues := validation.StringField(raw, field.name, field.minimum, -1)
		if len(issues) == 0 && field.name == "download_url" && !validURL(*value) {
			return raw, []validation.Issue{{Field: field.name, Code: "invalid_format", Message: "Invalid URL"}}
		}
		return raw, issues
	}
}

func invalidOption(field string, choices []string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_value",
		Message: `Invalid option: expected one of "` + strings.Join(choices, `"|"`) + `"`}
}

// sizeNumber follows JavaScript Number for JSON body values. An array first
// becomes its comma-joined string, so null entries are empty and booleans
// inside an array are text rather than numbers.
func sizeNumber(raw json.RawMessage) float64 {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var input any
	if decoder.Decode(&input) != nil {
		return math.NaN()
	}
	inArray := false
	for {
		switch value := input.(type) {
		case nil:
			return 0
		case bool:
			if inArray {
				return math.NaN()
			}
			if value {
				return 1
			}
			return 0
		case []any:
			switch len(value) {
			case 0:
				return 0
			case 1:
				input, inArray = value[0], true
			default:
				return math.NaN()
			}
		case string:
			return validation.QueryNumber(value)
		case json.Number:
			return validation.QueryNumber(value.String())
		default:
			return math.NaN()
		}
	}
}

func unexpectedType(field, wanted string, raw json.RawMessage) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type",
		Message: "Invalid input: expected " + wanted + ", received " + validation.JSONType(raw)}
}
