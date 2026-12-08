package openapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"mime"
	"slices"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
)

var ErrSchema = errors.New("openapi: request schema could not be compiled")

const validatorResource = "https://molecule.invalid/openapi-validator.json"

type Payload struct {
	Params    map[string]any `json:"params"`
	Query     map[string]any `json:"query"`
	Headers   map[string]any `json:"headers"`
	Body      *any           `json:"body,omitempty"`
	MediaType string         `json:"-"`
}

type Issue struct {
	In      string `json:"in"`
	Path    string `json:"path"`
	Message string `json:"message"`
	Code    string `json:"code"`
}

type ValidationResult struct {
	Success bool     `json:"success"`
	Data    *Payload `json:"data,omitempty"`
	Errors  []Issue  `json:"errors,omitempty"`
}

// OperationSource retains the original request sections and their local reference document.
type OperationSource struct {
	Request
	Document *Document
}

// AttachOperationSource returns an operation with its native validation sources.
func AttachOperationSource(operation Operation, source OperationSource) Operation {
	operation.source = &source
	return operation
}

func GetOperationSource(operation Operation) (OperationSource, bool) {
	if operation.source == nil {
		return OperationSource{}, false
	}
	return *operation.source, true
}

func AnnotateOperation(route Route, operation Operation, document *Document) Operation {
	source := OperationSource{Document: document}
	if route.Request != nil {
		source.Request = *route.Request
	}
	return AttachOperationSource(operation, source)
}

// ValidateRequest compiles and validates one request. Compile once for a handler serving many requests.
func ValidateRequest(operation Operation, payload Payload) (ValidationResult, error) {
	source, _ := GetOperationSource(operation)
	document := source.Document
	if document == nil {
		document = &Document{}
	}
	validator, err := document.Compile(operation)
	if err != nil {
		return ValidationResult{}, err
	}
	return validator.Validate(payload), nil
}

type Validator struct {
	params, query, headers *jsonschema.Schema
	body                   map[string]*jsonschema.Schema
	defaultBody            string
	requireBody            bool
	native                 NativeSchemas
	nativeBodyMedia        string
}

type localSchemasOnly struct{}

func (localSchemasOnly) Load(string) (any, error) { return nil, ErrSchema }

// Compile resolves the operation against its own document, without serving or
// loading schemas from URLs or files. A compiled Validator may be reused.
func (d *Document) Compile(operation Operation) (*Validator, error) {
	if d == nil {
		return nil, ErrSchema
	}
	source := Request{}
	if operation.source != nil {
		source = operation.source.Request
	}
	requests := map[string]Schema{
		"params":  sectionSchema(source.Params, operation.Parameters, "path"),
		"query":   sectionSchema(source.Query, operation.Parameters, "query"),
		"headers": sectionSchema(source.Headers, operation.Parameters, "header"),
	}
	compiled := &Validator{body: make(map[string]*jsonschema.Schema), native: source.native}
	contentTypes := make(map[string]string)
	if source.Body != nil {
		body := RequestBody{Required: true}
		if operation.RequestBody != nil {
			body = *operation.RequestBody
		}
		content := make(map[string]Media, len(body.Content)+1)
		maps.Copy(content, body.Content)
		mediaType := defaultString(source.BodyContentType, "application/json")
		compiled.nativeBodyMedia, _, _ = mime.ParseMediaType(mediaType)
		media := content[mediaType]
		media.Schema = source.Body
		content[mediaType] = media
		body.Content = content
		operation.RequestBody = &body
	}
	if operation.RequestBody != nil {
		compiled.requireBody = operation.RequestBody.Required
		if len(operation.RequestBody.Content) == 0 {
			return nil, ErrSchema
		}
		for index, content := range slices.Sorted(maps.Keys(operation.RequestBody.Content)) {
			mediaType, _, err := mime.ParseMediaType(content)
			if err != nil {
				return nil, ErrSchema
			}
			if _, exists := contentTypes[mediaType]; exists {
				return nil, ErrSchema
			}
			name := fmt.Sprintf("body%d", index)
			contentTypes[mediaType] = name
			schema := operation.RequestBody.Content[content].Schema
			if schema == nil {
				schema = Schema{}
			}
			requests[name] = schema
		}
	}
	components, err := schemaValues(d.Components.Schemas)
	if err != nil {
		return nil, err
	}
	defs, err := schemaValues(requests)
	if err != nil {
		return nil, err
	}
	compiler := jsonschema.NewCompiler()
	compiler.DefaultDraft(jsonschema.Draft2020)
	compiler.AssertFormat()
	compiler.UseLoader(localSchemasOnly{})
	document, err := jsonValue(d)
	if err != nil {
		return nil, ErrSchema
	}
	root, ok := document.(map[string]any)
	if !ok {
		return nil, ErrSchema
	}
	sectionsByName, ok := root["components"].(map[string]any)
	if !ok {
		return nil, ErrSchema
	}
	sectionsByName["schemas"] = components
	root["$defs"] = defs
	if err := compiler.AddResource(validatorResource, root); err != nil {
		return nil, ErrSchema
	}
	sections := map[string]**jsonschema.Schema{"params": &compiled.params, "query": &compiled.query, "headers": &compiled.headers}
	for name, target := range sections {
		if _, ok := defs[name]; ok {
			schema, err := compiler.Compile(validatorResource + "#/$defs/" + name)
			if err != nil {
				return nil, fmt.Errorf("%w: %s", ErrSchema, name)
			}
			*target = schema
		}
	}
	for _, mediaType := range slices.Sorted(maps.Keys(contentTypes)) {
		schema, err := compiler.Compile(validatorResource + "#/$defs/" + contentTypes[mediaType])
		if err != nil {
			return nil, fmt.Errorf("%w: body", ErrSchema)
		}
		compiled.body[mediaType] = schema
		if compiled.defaultBody == "" || mediaType == "application/json" {
			compiled.defaultBody = mediaType
		}
	}
	return compiled, nil
}

func sectionSchema(source Schema, parameters []Parameter, where string) Schema {
	if source == nil {
		properties := make(map[string]Schema)
		var required []string
		for _, param := range parameters {
			if param.In != where {
				continue
			}
			name := param.Name
			if where == "header" {
				name = strings.ToLower(name)
			}
			properties[name] = cloneMap(param.Schema)
			if param.Required || where == "path" {
				required = append(required, name)
			}
		}
		if len(properties) == 0 {
			return nil
		}
		source = Schema{"type": "object", "properties": properties}
		if len(required) > 0 {
			source["required"] = required
		}
		return source
	}
	if where == "path" && len(schemaProperties(source["properties"])) > 0 {
		result := maps.Clone(source)
		result["required"] = slices.Sorted(maps.Keys(schemaProperties(source["properties"])))
		return result
	}
	if where != "header" {
		return source
	}
	result := maps.Clone(source)
	props := make(map[string]Schema)
	for name, schema := range schemaProperties(result["properties"]) {
		props[strings.ToLower(name)] = schema
	}
	if len(props) > 0 {
		result["properties"] = props
	}
	switch names := result["required"].(type) {
	case []string:
		lower := make([]string, len(names))
		for i, name := range names {
			lower[i] = strings.ToLower(name)
		}
		result["required"] = lower
	case []any:
		lower := slices.Clone(names)
		for i, name := range names {
			if token, ok := name.(string); ok {
				lower[i] = strings.ToLower(token)
			}
		}
		result["required"] = lower
	}
	return result
}

func schemaValues(schemas map[string]Schema) (map[string]any, error) {
	result := make(map[string]any, len(schemas))
	for name, schema := range schemas {
		if schema == nil {
			continue
		}
		value, err := jsonValue(schema)
		if err != nil {
			return nil, ErrSchema
		}
		result[name] = normalizeSchema(value)
	}
	return result, nil
}

func normalizeSchema(value any) any {
	schema, ok := value.(map[string]any)
	if !ok {
		return value
	}
	for _, keyword := range []string{"properties", "patternProperties", "dependentSchemas", "$defs", "definitions"} {
		if entries, ok := schema[keyword].(map[string]any); ok {
			for name, entry := range entries {
				entries[name] = normalizeSchema(entry)
			}
		}
	}
	for _, keyword := range []string{"items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems"} {
		if value, ok := schema[keyword]; ok {
			schema[keyword] = normalizeSchema(value)
		}
	}
	for _, keyword := range []string{"allOf", "oneOf", "anyOf", "prefixItems"} {
		if options, ok := schema[keyword].([]any); ok {
			for i, option := range options {
				options[i] = normalizeSchema(option)
			}
		}
	}
	if schema["nullable"] == true {
		delete(schema, "nullable")
		return map[string]any{"anyOf": []any{schema, map[string]any{"type": "null"}}}
	}
	return schema
}

func jsonValue(input any) (any, error) {
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	if len(encoded) > 8<<20 {
		return nil, ErrSchema
	}
	return jsonschema.UnmarshalJSON(bytes.NewReader(encoded))
}

func (v *Validator) Validate(payload Payload) ValidationResult {
	issues := []Issue{}
	if payload.Params == nil {
		payload.Params = map[string]any{}
	}
	if payload.Query == nil {
		payload.Query = map[string]any{}
	}
	if payload.Headers == nil {
		payload.Headers = map[string]any{}
	}
	payload.Params = validateObject(&issues, "params", v.params, v.native.Params, payload.Params)
	payload.Query = validateObject(&issues, "query", v.query, v.native.Query, payload.Query)
	if v.headers != nil {
		headers := make(map[string]any, len(payload.Headers))
		for name, value := range payload.Headers {
			key := strings.ToLower(name)
			if _, exists := headers[key]; exists {
				issues = append(issues, Issue{In: "headers", Path: key, Code: "unrecognized_keys", Message: "Ambiguous header name"})
			}
			headers[key] = value
		}
		validated := validateObject(&issues, "headers", v.headers, v.native.Headers, headers)
		if v.native.Headers != nil {
			payload.Headers = validated
		}
	}
	media := v.defaultBody
	if payload.MediaType != "" {
		media, _, _ = mime.ParseMediaType(payload.MediaType)
	}
	if v.native.Body != nil && media == v.nativeBodyMedia {
		var input any
		if payload.Body != nil {
			input = *payload.Body
		}
		if result, ok := parseNative(&issues, "body", v.native.Body, input); ok {
			payload.Body = &result
		}
	} else if payload.Body == nil && v.requireBody {
		issues = append(issues, Issue{In: "body", Code: "invalid_type", Message: "Request body is required"})
	} else if payload.Body != nil && len(v.body) > 0 {
		if schema := v.body[media]; schema != nil {
			validateSection(&issues, "body", schema, *payload.Body)
		} else {
			issues = append(issues, Issue{In: "body", Code: "unsupported_media_type", Message: "Unsupported request media type"})
		}
	}
	if len(issues) > 0 {
		return ValidationResult{Errors: issues}
	}
	return ValidationResult{Success: true, Data: &payload}
}

func validateObject(issues *[]Issue, name string, schema *jsonschema.Schema, parser SchemaParser, input map[string]any) map[string]any {
	if parser == nil {
		validateSection(issues, name, schema, input)
		return input
	}
	result, ok := parseNative(issues, name, parser, maps.Clone(input))
	if !ok {
		return nil
	}
	if values, ok := result.(map[string]any); ok && values != nil {
		return values
	}
	*issues = append(*issues, Issue{In: name, Code: "invalid_type", Message: "Native request parser must return an object"})
	return nil
}

func validateSection(issues *[]Issue, name string, schema *jsonschema.Schema, input any) {
	if schema == nil {
		return
	}
	value, err := jsonValue(input)
	if err == nil {
		err = schema.Validate(value)
	}
	if err == nil {
		return
	}
	var invalid *jsonschema.ValidationError
	if errors.As(err, &invalid) {
		addIssues(issues, name, invalid)
		return
	}
	*issues = append(*issues, Issue{In: name, Code: "invalid_type", Message: "Request section is not valid JSON"})
}

func addIssues(issues *[]Issue, section string, result *jsonschema.ValidationError) {
	if len(*issues) >= 256 {
		return
	}
	path := strings.Join(result.InstanceLocation, ".")
	code, message := "invalid_value", "Value does not match the request schema"
	switch detail := result.ErrorKind.(type) {
	case *kind.Required:
		for _, field := range detail.Missing {
			if len(*issues) >= 256 {
				break
			}
			missing := field
			if path != "" {
				missing = path + "." + field
			}
			*issues = append(*issues, Issue{In: section, Path: missing, Code: "invalid_type", Message: "Required field is missing"})
		}
		return
	case *kind.OneOf, *kind.AnyOf:
		code, message = "invalid_union", "Value does not match the allowed schema alternatives"
	default:
		if len(result.Causes) > 0 {
			for _, cause := range result.Causes {
				addIssues(issues, section, cause)
			}
			return
		}
		if keywords := result.ErrorKind.KeywordPath(); len(keywords) > 0 {
			switch keywords[0] {
			case "type":
				code, message = "invalid_type", "Value has an unexpected type"
			case "pattern", "format":
				code, message = "invalid_string", "String does not match the required format"
			case "minimum", "exclusiveMinimum", "minLength", "minItems":
				code, message = "too_small", "Value is below the required minimum"
			case "maximum", "exclusiveMaximum", "maxLength", "maxItems":
				code, message = "too_big", "Value exceeds the allowed maximum"
			case "enum":
				code, message = "invalid_enum_value", "Value is outside the allowed list"
			case "const":
				code, message = "invalid_literal", "Value does not match the required literal"
			case "additionalProperties":
				code, message = "unrecognized_keys", "Object has unexpected properties"
			}
		}
	}
	*issues = append(*issues, Issue{In: section, Path: path, Code: code, Message: message})
}
