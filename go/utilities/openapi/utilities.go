package openapi

import (
	"maps"
	"net/url"
	"strconv"
	"strings"
)

// SchemaExporter supplies a JSON Schema from a native validation or reflection library.
type SchemaExporter interface {
	JSONSchema() (Schema, error)
}

// ToJSONSchema adapts a native schema exporter or a prebuilt JSON Schema fragment.
// Exported schemas inherit the document's dialect, and explicit fragments keep theirs.
func ToJSONSchema(input any) (Schema, error) {
	if exporter, ok := input.(SchemaExporter); ok {
		schema, err := exporter.JSONSchema()
		if err != nil || !IsJSONSchema(schema) {
			return nil, ErrSchema
		}
		result := maps.Clone(schema)
		delete(result, "$schema")
		return result, nil
	}
	value, err := jsonValue(input)
	schema, ok := value.(map[string]any)
	if err != nil || !ok || !hasSchemaKeyword(schema) {
		return nil, ErrSchema
	}
	return Schema(schema), nil
}

// IsJSONSchema reports whether the value is a JSON object with schema keywords.
func IsJSONSchema(input any) bool {
	value, err := jsonValue(input)
	schema, ok := value.(map[string]any)
	if err != nil || !ok {
		return false
	}
	return hasSchemaKeyword(schema)
}

func hasSchemaKeyword(schema map[string]any) bool {
	for _, name := range []string{"type", "$ref"} {
		if _, ok := schema[name].(string); ok {
			return true
		}
	}
	for _, name := range []string{"allOf", "oneOf", "anyOf", "enum"} {
		if _, ok := schema[name].([]any); ok {
			return true
		}
	}
	for _, name := range []string{"properties", "items"} {
		if _, ok := schema[name].(map[string]any); ok {
			return true
		}
	}
	_, ok := schema["const"]
	return ok
}

var unescapePointer = strings.NewReplacer("~1", "/", "~0", "~")

// ResolveRef resolves a local JSON Pointer without loading external schemas.
func ResolveRef(root any, ref string) (any, bool) {
	if !strings.HasPrefix(ref, "#/") {
		return nil, false
	}
	pointer, err := url.PathUnescape(ref[2:])
	if err != nil {
		return nil, false
	}
	current, err := jsonValue(root)
	if err != nil {
		return nil, false
	}
	for part := range strings.SplitSeq(pointer, "/") {
		key := unescapePointer.Replace(part)
		switch value := current.(type) {
		case map[string]any:
			var exists bool
			if current, exists = value[key]; !exists {
				return nil, false
			}
		case []any:
			index, err := strconv.Atoi(key)
			if err != nil || index < 0 || index >= len(value) || strconv.Itoa(index) != key {
				return nil, false
			}
			current = value[index]
		default:
			return nil, false
		}
	}
	return current, true
}
