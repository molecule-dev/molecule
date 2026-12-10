package template

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DecodeCreate parses the public create-template input.
func DecodeCreate(raw json.RawMessage) (CreateInput, []string) {
	return decodeTemplate(raw, CreateInput{}, true)
}

// DecodeUpdate parses the public update-template input.
func DecodeUpdate(raw json.RawMessage) (UpdateInput, []string) {
	return decodeTemplate(raw, UpdateInput{}, false)
}

func decodeTemplate[T any](raw json.RawMessage, result T, creating bool) (T, []string) {
	fields, issues := inputObject(raw, "", "object")
	if len(issues) != 0 {
		return result, issues
	}
	known := make(map[string]json.RawMessage, 8)
	if creating {
		issues = append(issues, inputString(known, fields, "resourceType", "resourceType", 1, 255, nil, "", false, false)...)
		issues = append(issues, inputString(known, fields, "slug", "slug", 1, 255, slugPattern, `^[a-z0-9][a-z0-9-_]*$`, false, false)...)
	}
	issues = append(issues, inputString(known, fields, "name", "name", 1, 255, nil, "", !creating, false)...)
	issues = append(issues, inputString(known, fields, "description", "description", 0, 2048, nil, "", true, true)...)
	if snapshot, present := fields["snapshot"]; present {
		known["snapshot"] = snapshot
	} else if creating {
		issues = append(issues, "snapshot: Invalid input: expected nonoptional, received undefined")
	}
	if variables, present := fields["variables"]; present {
		value, variableIssues := inputVariables(variables)
		known["variables"] = value
		issues = append(issues, variableIssues...)
	}
	if tags, present := fields["tags"]; present {
		items, arrayIssues := inputArray(tags, "tags")
		issues = append(issues, arrayIssues...)
		for i, item := range items {
			_, itemIssues := resourcewire.ReadStringField(fmt.Sprintf("tags.%d", i), item, 1, 64)
			issues = append(issues, itemIssues...)
		}
		known["tags"] = tags
	}
	issues = append(issues, inputBoolean(known, fields, "isPublic", "isPublic")...)
	if len(issues) != 0 {
		return result, issues
	}
	data, err := json.Marshal(known)
	if err != nil || json.Unmarshal(data, &result) != nil {
		return result, []string{": Invalid input"}
	}
	return result, nil
}

// DecodeInstantiation validates the optional primitive substitution values.
func DecodeInstantiation(raw json.RawMessage) (Values, []string) {
	if validation.JSONType(raw) == "undefined" || validation.JSONType(raw) == "null" {
		return nil, nil
	}
	outer, issues := inputObject(raw, "", "object")
	if len(issues) != 0 || len(outer["variables"]) == 0 {
		return nil, issues
	}
	values, issues := inputObject(outer["variables"], "variables", "record")
	if len(issues) != 0 {
		return nil, issues
	}
	// JSON.parse preserves the last value for a key and lists array-index keys first.
	decoder := json.NewDecoder(bytes.NewReader(outer["variables"]))
	_, _ = decoder.Token()
	seen := make(map[string]bool, len(values))
	names := make([]string, 0, len(values))
	for decoder.More() {
		key, err := decoder.Token()
		name, valid := key.(string)
		var value json.RawMessage
		if err != nil || !valid || decoder.Decode(&value) != nil {
			return nil, []string{"variables: Invalid input"}
		}
		if !seen[name] {
			names = append(names, name)
			seen[name] = true
		}
	}
	sortObjectProperties(names)
	for _, name := range names {
		if _, err := scalar(values[name]); err != nil {
			issues = append(issues, "variables."+name+": Invalid input")
		}
	}
	return values, issues
}

// JSON.parse enumerates numeric array-index property names before other keys.
func sortObjectProperties(names []string) {
	slices.SortStableFunc(names, func(a, b string) int { return cmp.Compare(propertyIndex(a), propertyIndex(b)) })
}

func propertyIndex(name string) uint64 {
	const nonIndex = 1<<32 - 1
	index, err := strconv.ParseUint(name, 10, 32)
	if err != nil || strconv.FormatUint(index, 10) != name {
		return nonIndex
	}
	return index
}

func inputObject(raw json.RawMessage, name, expected string) (map[string]json.RawMessage, []string) {
	var object map[string]json.RawMessage
	if err := json.Unmarshal(raw, &object); err != nil || object == nil {
		return nil, []string{name + ": Invalid input: expected " + expected + ", received " + validation.JSONType(raw)}
	}
	return object, nil
}

func inputArray(raw json.RawMessage, name string) ([]json.RawMessage, []string) {
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil || items == nil {
		return nil, []string{name + ": Invalid input: expected array, received " + validation.JSONType(raw)}
	}
	return items, nil
}

func inputString(known, raw map[string]json.RawMessage, key, field string, minLength, maxLength int,
	pattern *regexp.Regexp, wirePattern string, optional, nullable bool,
) []string {
	value, present := raw[key]
	if !present && optional {
		return nil
	}
	known[key] = value
	if nullable && validation.JSONType(value) == "null" {
		return nil
	}
	text, issues := resourcewire.ReadStringField(field, value, minLength, maxLength)
	if pattern != nil && text != nil && !pattern.MatchString(*text) {
		issues = append(issues, field+": Invalid string: must match pattern /"+wirePattern+"/")
	}
	return issues
}

func inputBoolean(known, raw map[string]json.RawMessage, key, field string) []string {
	if value, present := raw[key]; present {
		if actual := validation.JSONType(value); actual != "boolean" {
			return []string{field + ": Invalid input: expected boolean, received " + actual}
		}
		known[key] = value
	}
	return nil
}

func inputVariables(raw json.RawMessage) (json.RawMessage, []string) {
	items, issues := inputArray(raw, "variables")
	variables := make([]map[string]json.RawMessage, 0, len(items))
	for i, item := range items {
		prefix := fmt.Sprintf("variables.%d", i)
		fields, objectIssues := inputObject(item, prefix, "object")
		if len(objectIssues) != 0 {
			issues = append(issues, objectIssues...)
			continue
		}
		known := make(map[string]json.RawMessage, 4)
		issues = append(issues, inputString(known, fields, "name", prefix+".name", 1, 64, namePattern, `^[a-zA-Z_][a-zA-Z0-9_]*$`, false, false)...)
		if value, present := fields["defaultValue"]; present {
			if _, err := scalar(value); err != nil {
				issues = append(issues, prefix+".defaultValue: Invalid input")
			}
			known["defaultValue"] = value
		}
		issues = append(issues, inputBoolean(known, fields, "required", prefix+".required")...)
		issues = append(issues, inputString(known, fields, "description", prefix+".description", 0, 512, nil, "", true, false)...)
		variables = append(variables, known)
	}
	if len(issues) != 0 {
		return nil, issues
	}
	encoded, _ := json.Marshal(variables)
	return encoded, nil
}
