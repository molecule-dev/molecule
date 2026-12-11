package aitools

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// ToolParameter describes the part of a tool property used for normalizing calls.
type ToolParameter struct {
	Type string `json:"type"`
}

// ToolParameters are the named and required fields of an object tool schema.
type ToolParameters struct {
	Properties map[string]ToolParameter `json:"properties"`
	Required   []string                 `json:"required"`
}

// InputAlias records a recognized parameter spelling without storing a value.
type InputAlias struct{ From, To string }

// NormalizedToolInput retains original parameters alongside any recovered aliases.
type NormalizedToolInput struct {
	Input   map[string]json.RawMessage `json:"-"`
	Missing []string                   `json:"missing"`
	Aliased []InputAlias               `json:"aliased"`
}

func (NormalizedToolInput) String() string         { return "normalized tool parameters" }
func (input NormalizedToolInput) GoString() string { return input.String() }

var parameterAliases = map[string][]string{
	"command":  {"cmd", "shell", "script", "bash", "commandLine", "command_line", "run"},
	"path":     {"file", "filePath", "file_path", "filename", "file_name", "filepath", "target"},
	"content":  {"contents", "body", "text", "data", "source", "markdown", "fileContent", "file_content"},
	"pattern":  {"query", "regex", "search", "searchPattern", "search_pattern", "text"},
	"old_path": {"from", "src", "source", "sourcePath", "source_path", "oldPath", "old"},
	"new_path": {"to", "dest", "destination", "destinationPath", "destination_path", "newPath", "new"},
	"name":     {"skill", "skillName", "skill_name", "title", "planName", "plan_name"},
	"cwd":      {"dir", "directory", "workdir", "workingDirectory", "working_directory"},
	"include":  {"glob", "filePattern", "file_pattern"},
}

var camelPiece = regexp.MustCompile(`_[a-z]`)
var snakePiece = regexp.MustCompile(`([a-z0-9])([A-Z])`)

// NormalizeToolInput recovers recognized spellings of declared parameters. It
// keeps unknown fields available so the receiving handler can validate them.
func NormalizeToolInput(schema ToolParameters, raw json.RawMessage) (NormalizedToolInput, error) {
	normalized := NormalizedToolInput{Missing: []string{}, Aliased: []InputAlias{}}
	raw = bytes.TrimSpace(raw)
	if len(raw) > 1<<20 {
		return normalized, ErrInput
	}
	if len(raw) > 0 && raw[0] == '{' {
		if err := json.Unmarshal(raw, &normalized.Input); err != nil {
			return normalized, ErrInput
		}
	} else {
		if len(raw) > 0 && !json.Valid(raw) {
			return normalized, ErrInput
		}
		normalized.Input = make(map[string]json.RawMessage)
	}
	for _, name := range slices.Sorted(maps.Keys(schema.Properties)) {
		if !presentParameter(normalized.Input[name]) {
			camel := camelPiece.ReplaceAllStringFunc(name, func(part string) string { return strings.ToUpper(part[1:]) })
			snake := strings.ToLower(snakePiece.ReplaceAllString(name, `${1}_${2}`))
			candidates := append([]string{camel, snake}, parameterAliases[name]...)
			for _, alias := range candidates {
				if _, declared := schema.Properties[alias]; declared || !presentParameter(normalized.Input[alias]) {
					continue
				}
				normalized.Input[name] = normalized.Input[alias]
				normalized.Aliased = append(normalized.Aliased, InputAlias{From: alias, To: name})
				break
			}
		}
		if value, exists := normalized.Input[name]; exists && schema.Properties[name].Type == "string" {
			normalized.Input[name] = stringifyParameter(value)
		}
	}
	for _, name := range schema.Required {
		value := normalized.Input[name]
		if !presentParameter(value) {
			normalized.Missing = append(normalized.Missing, name)
			continue
		}
		var text string
		if name != "content" && value[0] == '"' && json.Unmarshal(value, &text) == nil && strings.TrimFunc(text, validation.JavaScriptWhitespace) == "" {
			normalized.Missing = append(normalized.Missing, name)
		}
	}
	return normalized, nil
}

func presentParameter(value json.RawMessage) bool {
	return len(value) != 0 && !bytes.Equal(value, []byte("null"))
}

func stringifyParameter(value json.RawMessage) json.RawMessage {
	if !presentParameter(value) {
		return value
	}
	switch value[0] {
	case '"', '[', '{':
		return value
	case 't', 'f':
		return json.RawMessage(`"` + string(value) + `"`)
	}
	var number float64
	if err := json.Unmarshal(value, &number); err != nil {
		return value
	}
	if number == 0 {
		return json.RawMessage(`"0"`)
	}
	encoded, err := json.Marshal(number)
	if err != nil {
		return value
	}
	return json.RawMessage(`"` + string(encoded) + `"`)
}

func missingParameters(name string, schema ToolParameters, missing []string) error {
	example := make(map[string]string, len(schema.Required))
	for _, field := range schema.Required {
		example[field] = "<value>"
		if value := schema.Properties[field].Type; value != "" {
			example[field] = "<" + value + ">"
		}
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(example)
	return fmt.Errorf("%w: %s requires %s. Call it with %s", ErrInput, name, strings.Join(missing, ", "), bytes.TrimSpace(encoded.Bytes()))
}
