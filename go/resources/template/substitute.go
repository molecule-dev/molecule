package template

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
)

// The explicit whitespace set follows JavaScript's whitespace in placeholders.
var placeholder = regexp.MustCompile(`\{\{[\s\v\p{Zs}\x{2028}\x{2029}\x{FEFF}]*([a-zA-Z_][a-zA-Z0-9_]*)[\s\v\p{Zs}\x{2028}\x{2029}\x{FEFF}]*\}\}`)

func scalar(raw json.RawMessage) (any, error) {
	var result any
	if err := json.Unmarshal(raw, &result); err != nil {
		return nil, err
	}
	switch result.(type) {
	case nil, string, float64, bool:
		return result, nil
	default:
		return nil, errors.New("template: expected a primitive value")
	}
}

func substituteString(input string, values map[string]string, missing *[]string) string {
	return placeholder.ReplaceAllStringFunc(input, func(match string) string {
		name := placeholder.FindStringSubmatch(match)[1]
		if value, found := values[name]; found {
			return value
		}
		if !slices.Contains(*missing, name) {
			*missing = append(*missing, name)
		}
		return match
	})
}

// MergeVariableValues returns a copy of the defaults overlaid with supplied values.
// A nil value is omitted and an explicit JSON null is an override.
func MergeVariableValues(declared []Variable, supplied Values) Values {
	result := make(Values, len(declared)+len(supplied))
	for _, variable := range declared {
		if variable.DefaultValue != nil {
			result[variable.Name] = slices.Clone(variable.DefaultValue)
		}
	}
	for name, value := range supplied {
		if value != nil {
			result[name] = slices.Clone(value)
		}
	}
	return result
}

func substitutionValues(values Values) (map[string]string, error) {
	text := make(map[string]string, len(values))
	for name, raw := range values {
		if raw == nil {
			continue
		}
		value, err := scalar(raw)
		if err != nil {
			return nil, &InvalidInput{"variables." + name}
		}
		switch value := value.(type) {
		case nil:
			text[name] = ""
		case string:
			text[name] = value
		default:
			if value == float64(0) {
				text[name] = "0"
			} else {
				encoded, err := json.Marshal(value)
				if err != nil {
					return nil, &InvalidInput{"variables." + name}
				}
				text[name] = string(encoded)
			}
		}
	}
	return text, nil
}

// SubstituteString resolves placeholders in one string, returning missing names
// in the order they appear. Values must be JSON primitives.
func SubstituteString(input string, values Values) (string, []string, error) {
	text, err := substitutionValues(values)
	if err != nil {
		return "", nil, err
	}
	missing := []string{}
	result := substituteString(input, text, &missing)
	return result, missing, nil
}

// Substitute resolves placeholders in the string leaves of a JSON snapshot.
func Substitute(snapshot json.RawMessage, values Values) (any, []string, error) {
	text, err := substitutionValues(values)
	if err != nil {
		return nil, nil, err
	}
	if !json.Valid(snapshot) {
		return nil, nil, &InvalidInput{"snapshot"}
	}
	decoder := json.NewDecoder(bytes.NewReader(snapshot))
	decoder.UseNumber()
	parsed, err := readTemplateValue(decoder)
	if err != nil {
		return nil, nil, err
	}
	missing := []string{}
	return replaceTemplateValues(parsed, text, &missing), missing, nil
}

// Instantiate resolves string leaves only. A null value supplies an empty
// substitution and still appears as missing for a required declaration.
func Instantiate(snapshot json.RawMessage, declared []Variable, supplied Values) (Instance, error) {
	resolved := MergeVariableValues(declared, supplied)
	payload, missing, err := Substitute(snapshot, resolved)
	if err != nil {
		return Instance{}, err
	}
	result := Instance{ResolvedVariables: resolved, MissingVariables: missing, Payload: payload}
	for _, variable := range declared {
		raw := strings.TrimSpace(string(result.ResolvedVariables[variable.Name]))
		if variable.Required != nil && *variable.Required && (raw == "" || raw == "null") && !slices.Contains(result.MissingVariables, variable.Name) {
			result.MissingVariables = append(result.MissingVariables, variable.Name)
		}
	}
	return result, nil
}

type templateObject struct {
	properties []string
	values     map[string]any
}

func readTemplateValue(decoder *json.Decoder) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	switch token {
	case json.Delim('{'):
		result := templateObject{values: make(map[string]any)}
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return nil, err
			}
			name := key.(string)
			value, err := readTemplateValue(decoder)
			if err != nil {
				return nil, err
			}
			if _, exists := result.values[name]; !exists {
				result.properties = append(result.properties, name)
			}
			result.values[name] = value
		}
		_, err := decoder.Token()
		return result, err
	case json.Delim('['):
		result := make([]any, 0)
		for decoder.More() {
			value, err := readTemplateValue(decoder)
			if err != nil {
				return nil, err
			}
			result = append(result, value)
		}
		_, err := decoder.Token()
		return result, err
	default:
		return token, nil
	}
}

func replaceTemplateValues(value any, values map[string]string, missing *[]string) any {
	switch object := value.(type) {
	case templateObject:
		sortObjectProperties(object.properties)
		for _, name := range object.properties {
			object.values[name] = replaceTemplateValues(object.values[name], values, missing)
		}
		return object.values
	case []any:
		for index, item := range object {
			object[index] = replaceTemplateValues(item, values, missing)
		}
		return object
	case string:
		return substituteString(object, values, missing)
	default:
		return value
	}
}
