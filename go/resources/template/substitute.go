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

// Instantiate resolves string leaves only. A null value supplies an empty
// substitution and still appears as missing for a required declaration.
func Instantiate(snapshot json.RawMessage, declared []Variable, supplied Values) (Instance, error) {
	result := Instance{ResolvedVariables: make(Values, len(declared)+len(supplied)), MissingVariables: []string{}}
	for _, variable := range declared {
		if variable.DefaultValue != nil {
			result.ResolvedVariables[variable.Name] = slices.Clone(variable.DefaultValue)
		}
	}
	for name, value := range supplied {
		result.ResolvedVariables[name] = slices.Clone(value)
	}
	text := make(map[string]string, len(result.ResolvedVariables))
	for name, raw := range result.ResolvedVariables {
		value, err := scalar(raw)
		if err != nil {
			return Instance{}, &InvalidInput{"variables." + name}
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
					return Instance{}, &InvalidInput{"variables." + name}
				}
				text[name] = string(encoded)
			}
		}
	}
	if !json.Valid(snapshot) {
		return Instance{}, &InvalidInput{"snapshot"}
	}
	decoder := json.NewDecoder(bytes.NewReader(snapshot))
	decoder.UseNumber()
	var err error
	result.Payload, err = substituteValue(decoder, text, &result.MissingVariables)
	if err != nil {
		return Instance{}, err
	}
	for _, variable := range declared {
		raw := strings.TrimSpace(string(result.ResolvedVariables[variable.Name]))
		if variable.Required != nil && *variable.Required && (raw == "" || raw == "null") && !slices.Contains(result.MissingVariables, variable.Name) {
			result.MissingVariables = append(result.MissingVariables, variable.Name)
		}
	}
	return result, nil
}

func substituteValue(decoder *json.Decoder, values map[string]string, missing *[]string) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	switch token {
	case json.Delim('{'):
		result := make(map[string]any)
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return nil, err
			}
			value, err := substituteValue(decoder, values, missing)
			if err != nil {
				return nil, err
			}
			result[key.(string)] = value
		}
		_, err := decoder.Token()
		return result, err
	case json.Delim('['):
		result := make([]any, 0)
		for decoder.More() {
			value, err := substituteValue(decoder, values, missing)
			if err != nil {
				return nil, err
			}
			result = append(result, value)
		}
		_, err := decoder.Token()
		return result, err
	default:
		if text, ok := token.(string); ok {
			return substituteString(text, values, missing), nil
		}
		return token, nil
	}
}
