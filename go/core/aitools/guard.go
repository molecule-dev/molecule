package aitools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// ToolInputError is returned by a tool handler to refuse a call with a verbatim
// model-facing message (bypassing the guard's generic failure wrapper).
type ToolInputError struct {
	Message string
}

// NewToolInputError constructs a ToolInputError with the given message.
func NewToolInputError(message string) *ToolInputError {
	return &ToolInputError{Message: message}
}

func (e *ToolInputError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

// NormalizableSchemaProperty describes one property of a NormalizableSchema.
type NormalizableSchemaProperty struct {
	Type        string `json:"type,omitempty"`
	Description string `json:"description,omitempty"`
}

// NormalizableSchemaParams holds the parameters object of a NormalizableSchema.
type NormalizableSchemaParams struct {
	Type       string                                `json:"type,omitempty"`
	Properties map[string]NormalizableSchemaProperty `json:"properties,omitempty"`
	Required   []string                              `json:"required,omitempty"`
}

// NormalizableSchema matches the JSON-Schema shape every tool declares.
type NormalizableSchema struct {
	Name       string                    `json:"name"`
	Parameters *NormalizableSchemaParams `json:"parameters,omitempty"`
}

// NormalizedInput is the map-based result of normalizing one tool call's input.
type NormalizedInput struct {
	Input   map[string]any `json:"input"`
	Missing []string       `json:"missing"`
	Aliased []string       `json:"aliased"`
}

// GuardOptions configures GuardToolExecute and GuardAITool.
type GuardOptions struct {
	// RedactError redacts thrown error messages before returning them to the model.
	// Defaults to RedactSecrets when nil.
	RedactError func(message string) string
}

func normalizableSchemaFromTool(name string, raw json.RawMessage) NormalizableSchema {
	schema := NormalizableSchema{Name: name}
	if len(bytes.TrimSpace(raw)) > 0 {
		var params NormalizableSchemaParams
		if json.Unmarshal(raw, &params) == nil {
			schema.Parameters = &params
		}
	}
	return schema
}

func guardCaseVariants(key string) []string {
	camel := camelPiece.ReplaceAllStringFunc(key, func(part string) string { return strings.ToUpper(part[1:]) })
	snake := strings.ToLower(snakePiece.ReplaceAllString(key, `${1}_${2}`))
	var out []string
	if camel != key {
		out = append(out, camel)
	}
	if snake != key && snake != camel {
		out = append(out, snake)
	}
	return out
}

func guardPresent(obj map[string]any, key string) bool {
	val, exists := obj[key]
	return exists && val != nil
}

// NormalizeToolInputMap normalizes a decoded tool input map using known parameter
// aliases, camelCase/snake_case variants, and string coercion for declared string fields.
func NormalizeToolInputMap(schema NormalizableSchema, raw any) NormalizedInput {
	input := make(map[string]any)
	switch v := raw.(type) {
	case map[string]any:
		maps.Copy(input, v)
	case json.RawMessage:
		if len(bytes.TrimSpace(v)) > 0 && bytes.TrimSpace(v)[0] == '{' {
			_ = json.Unmarshal(v, &input)
		}
	case []byte:
		if len(bytes.TrimSpace(v)) > 0 && bytes.TrimSpace(v)[0] == '{' {
			_ = json.Unmarshal(v, &input)
		}
	}

	var properties map[string]NormalizableSchemaProperty
	var required []string
	if schema.Parameters != nil {
		properties = schema.Parameters.Properties
		required = schema.Parameters.Required
	}
	declared := slices.Sorted(maps.Keys(properties))
	declaredSet := make(map[string]bool, len(declared))
	for _, k := range declared {
		declaredSet[k] = true
	}

	var aliased []string
	for _, key := range declared {
		if guardPresent(input, key) {
			continue
		}
		candidates := append(guardCaseVariants(key), parameterAliases[key]...)
		for _, alias := range candidates {
			if declaredSet[alias] || !guardPresent(input, alias) {
				continue
			}
			input[key] = input[alias]
			aliased = append(aliased, alias+"→"+key)
			break
		}
	}

	for _, key := range declared {
		if properties[key].Type != "string" {
			continue
		}
		switch val := input[key].(type) {
		case float64:
			input[key] = strconv.FormatFloat(val, 'f', -1, 64)
		case int:
			input[key] = strconv.Itoa(val)
		case int64:
			input[key] = strconv.FormatInt(val, 10)
		case json.Number:
			input[key] = val.String()
		case bool:
			input[key] = strconv.FormatBool(val)
		}
	}

	var missing []string
	for _, key := range required {
		if !guardPresent(input, key) {
			missing = append(missing, key)
			continue
		}
		if s, ok := input[key].(string); ok && key != "content" && strings.TrimFunc(s, validation.JavaScriptWhitespace) == "" {
			missing = append(missing, key)
		}
	}
	if missing == nil {
		missing = []string{}
	}
	if aliased == nil {
		aliased = []string{}
	}
	return NormalizedInput{Input: input, Missing: missing, Aliased: aliased}
}

// MissingParamError formats the model-facing error returned when required parameters
// are still missing after normalization.
func MissingParamError(schema NormalizableSchema, input map[string]any, missing []string) string {
	var properties map[string]NormalizableSchemaProperty
	var required []string
	if schema.Parameters != nil {
		properties = schema.Parameters.Properties
		required = schema.Parameters.Required
	}
	sent := slices.Sorted(maps.Keys(input))
	quotedMissing := make([]string, len(missing))
	for i, k := range missing {
		quotedMissing[i] = `"` + k + `"`
	}
	example := make(map[string]string, len(required))
	for _, k := range required {
		typ := properties[k].Type
		if typ == "" {
			typ = "value"
		}
		example[k] = "<" + typ + ">"
	}
	var encoded bytes.Buffer
	enc := json.NewEncoder(&encoded)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(example)
	exampleJSON := string(bytes.TrimSpace(encoded.Bytes()))

	paramPhrase := "the parameters"
	if len(missing) == 1 {
		paramPhrase = "the parameter"
	}
	sentClause := "You sent no parameters. "
	if len(sent) > 0 {
		sentClause = "You sent: " + strings.Join(sent, ", ") + ". "
	}
	return fmt.Sprintf(
		"%s needs %s %s. %sCall it as %s. This is a parameter-name problem, not a broken tool — retry the same call with the names above.",
		schema.Name, paramPhrase, strings.Join(quotedMissing, ", "), sentClause, exampleJSON,
	)
}

func formatGuardedError(schema NormalizableSchema, input map[string]any, missing []string, err error, redact func(string) string) map[string]any {
	var inputErr *ToolInputError
	if errors.As(err, &inputErr) {
		return map[string]any{"error": inputErr.Error()}
	}
	if len(missing) > 0 {
		return map[string]any{"error": MissingParamError(schema, input, missing)}
	}
	msg := redact(err.Error())
	sent := slices.Sorted(maps.Keys(input))
	sentStr := "(none)"
	if len(sent) > 0 {
		sentStr = strings.Join(sent, ", ")
	}
	req := []string{}
	if schema.Parameters != nil && len(schema.Parameters.Required) > 0 {
		req = schema.Parameters.Required
	}
	reqJSON, _ := json.Marshal(req)
	return map[string]any{
		"error": fmt.Sprintf(
			"%s failed: %s. Parameters sent: %s. This tool expects %s — check them and retry.",
			schema.Name, msg, sentStr, string(reqJSON),
		),
	}
}

// GuardToolExecute wraps a tool handler so every call is normalized first and any
// returned error becomes a model-actionable error object with secret redaction.
func GuardToolExecute(
	schema NormalizableSchema,
	impl func(ctx context.Context, input map[string]any) (any, error),
	opts ...GuardOptions,
) func(ctx context.Context, raw any) (any, error) {
	redact := RedactSecrets
	if len(opts) > 0 && opts[0].RedactError != nil {
		redact = opts[0].RedactError
	}
	return func(ctx context.Context, raw any) (any, error) {
		norm := NormalizeToolInputMap(schema, raw)
		res, err := impl(ctx, norm.Input)
		if err != nil {
			return formatGuardedError(schema, norm.Input, norm.Missing, err, redact), nil
		}
		return res, nil
	}
}

// GuardAITool returns a copy of an ai.Tool whose Execute is wrapped with input
// normalization and error redaction/formatting matching TS guardAITool.
func GuardAITool(tool ai.Tool, opts ...GuardOptions) ai.Tool {
	redact := RedactSecrets
	if len(opts) > 0 && opts[0].RedactError != nil {
		redact = opts[0].RedactError
	}
	schema := normalizableSchemaFromTool(tool.Name, tool.Schema)
	orig := tool.Execute
	guarded := tool
	guarded.Schema = bytes.Clone(tool.Schema)
	guarded.Execute = func(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
		norm := NormalizeToolInputMap(schema, raw)
		encodedInput, err := json.Marshal(norm.Input)
		if err != nil {
			out, _ := json.Marshal(formatGuardedError(schema, norm.Input, norm.Missing, err, redact))
			return out, nil
		}
		res, execErr := orig(ctx, encodedInput)
		if execErr != nil {
			out, _ := json.Marshal(formatGuardedError(schema, norm.Input, norm.Missing, execErr, redact))
			return out, nil
		}
		return res, nil
	}
	return guarded
}

// DeferredToolCatalogOptions configures CreateDeferredToolCatalog.
type DeferredToolCatalogOptions struct {
	Available    func() []ai.Tool
	InitialNames map[string]bool
	LoadedNames  []string
	OnLoad       func(names []string)
}

// DeferredToolCatalog exposes a small initial set of ai.Tools plus a load_tools
// discovery tool that reveals additional permitted schemas on demand.
type DeferredToolCatalog struct {
	mu           sync.Mutex
	available    func() []ai.Tool
	initialNames map[string]bool
	loaded       []string
	onLoad       func([]string)
}

// CreateDeferredToolCatalog constructs an ai.Tool-based deferred catalog matching TS
// createDeferredToolCatalog (complementary to NewCatalog).
func CreateDeferredToolCatalog(options DeferredToolCatalogOptions) *DeferredToolCatalog {
	initCopy := make(map[string]bool, len(options.InitialNames))
	for k, v := range options.InitialNames {
		if v {
			initCopy[k] = true
		}
	}
	var loaded []string
	seen := make(map[string]bool)
	for _, name := range options.LoadedNames {
		if name != "" && name != loaderName && !seen[name] {
			seen[name] = true
			loaded = append(loaded, name)
		}
	}
	return &DeferredToolCatalog{
		available:    options.Available,
		initialNames: initCopy,
		loaded:       loaded,
		onLoad:       options.OnLoad,
	}
}

func (c *DeferredToolCatalog) allowedTools() []ai.Tool {
	if c.available == nil {
		return nil
	}
	var out []ai.Tool
	for _, t := range c.available() {
		if t.Name != loaderName {
			out = append(out, t)
		}
	}
	return out
}

func firstSentenceUpTo(s string, maxChars int) string {
	cut := len(s)
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			cut = i
			break
		}
		if i > 0 && (s[i-1] == '.' || s[i-1] == '!' || s[i-1] == '?') && (s[i] == ' ' || s[i] == '\t') {
			cut = i
			break
		}
	}
	part := s[:cut]
	if len(part) > maxChars {
		return trimUTF8(part, maxChars)
	}
	return part
}

// Loader returns the load_tools ai.Tool with a dynamic description listing deferred tools.
func (c *DeferredToolCatalog) Loader() ai.Tool {
	tools := c.allowedTools()
	var summaries []string
	for _, t := range tools {
		if !c.initialNames[t.Name] {
			summaries = append(summaries, t.Name+": "+firstSentenceUpTo(t.Description, 160))
		}
	}
	desc := "Load additional tools by exact name before calling them. Loading only exposes their " +
		"schemas; it does not run them. They remain available for later requests. Other tools: " +
		strings.Join(summaries, "; ")
	return ai.Tool{
		Name:        loaderName,
		Description: desc,
		Schema:      json.RawMessage(`{"type":"object","properties":{"names":{"type":"array","items":{"type":"string"},"minItems":1,"description":"Exact tool names to load together, for example [\"git_push\", \"git_pull\"]."}},"required":["names"]}`),
		Execute: func(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
			var payload struct {
				Names []any `json:"names"`
			}
			if err := json.Unmarshal(raw, &payload); err != nil || len(payload.Names) == 0 {
				return marshalJSONRaw(map[string]any{
					"error": "names must be a nonempty array of exact tool names. Nothing was loaded.",
				})
			}
			names := make([]string, 0, len(payload.Names))
			for _, item := range payload.Names {
				s, ok := item.(string)
				if !ok {
					return marshalJSONRaw(map[string]any{
						"error": "names must be a nonempty array of exact tool names. Nothing was loaded.",
					})
				}
				names = append(names, s)
			}
			permitted := make(map[string]bool)
			for _, t := range c.allowedTools() {
				permitted[t.Name] = true
			}
			var refused []string
			for _, name := range names {
				if !permitted[name] {
					refused = append(refused, name)
				}
			}
			if len(refused) > 0 {
				return marshalJSONRaw(map[string]any{
					"error": fmt.Sprintf("Tools unavailable in the current mode: %s. Nothing was loaded.", strings.Join(refused, ", ")),
				})
			}
			c.mu.Lock()
			for _, name := range names {
				if !slices.Contains(c.loaded, name) {
					c.loaded = append(c.loaded, name)
				}
			}
			snapshot := slices.Clone(c.loaded)
			c.mu.Unlock()
			if c.onLoad != nil {
				c.onLoad(snapshot)
			}
			unique := make([]string, 0, len(names))
			for _, name := range names {
				if !slices.Contains(unique, name) {
					unique = append(unique, name)
				}
			}
			return marshalJSONRaw(map[string]any{
				"loaded":  unique,
				"message": "Schemas loaded. Call these tools with their declared arguments.",
			})
		},
	}
}

// Select returns initial tools, the loader tool, and any loaded tools in stable load order.
func (c *DeferredToolCatalog) Select() []ai.Tool {
	tools := c.allowedTools()
	byName := make(map[string]ai.Tool, len(tools))
	out := make([]ai.Tool, 0, len(tools)+1)
	for _, t := range tools {
		byName[t.Name] = t
		if c.initialNames[t.Name] {
			out = append(out, t)
		}
	}
	out = append(out, c.Loader())
	c.mu.Lock()
	loaded := slices.Clone(c.loaded)
	c.mu.Unlock()
	for _, name := range loaded {
		if t, ok := byName[name]; ok && !c.initialNames[name] {
			out = append(out, t)
		}
	}
	return out
}

func marshalJSONRaw(v any) (json.RawMessage, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(b), nil
}

// sortedKeys returns sorted keys of a string-keyed map.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
