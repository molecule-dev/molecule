package openapi

import (
	"net/url"
	"strconv"
	"strings"
)

// IsJSONSchema reports whether the value is a JSON object with schema keywords.
func IsJSONSchema(input any) bool {
	value, err := jsonValue(input)
	schema, ok := value.(map[string]any)
	if err != nil || !ok {
		return false
	}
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
	_, ok = schema["const"]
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
