// Package openapi builds and serves OpenAPI 3.1 contracts for Go HTTP routes.
package openapi

import (
	"errors"
	"maps"
	"regexp"
	"slices"
	"strings"
)

type Schema map[string]any

type Contact struct {
	Name  string `json:"name,omitempty"`
	URL   string `json:"url,omitempty"`
	Email string `json:"email,omitempty"`
}

type License struct {
	Name       string `json:"name"`
	URL        string `json:"url,omitempty"`
	Identifier string `json:"identifier,omitempty"`
}

type Info struct {
	Title          string   `json:"title"`
	Version        string   `json:"version"`
	Description    string   `json:"description,omitempty"`
	TermsOfService string   `json:"termsOfService,omitempty"`
	Contact        *Contact `json:"contact,omitempty"`
	License        *License `json:"license,omitempty"`
}

type Server struct {
	URL         string                    `json:"url"`
	Description string                    `json:"description,omitempty"`
	Variables   map[string]ServerVariable `json:"variables,omitempty"`
}

type ServerVariable struct {
	Default     string   `json:"default"`
	Enum        []string `json:"enum,omitempty"`
	Description string   `json:"description,omitempty"`
}

type Parameter struct {
	Name        string `json:"name"`
	In          string `json:"in"`
	Description string `json:"description,omitempty"`
	Required    bool   `json:"required"`
	Schema      Schema `json:"schema,omitempty"`
	Example     any    `json:"example,omitempty"`
}

type Media struct {
	Schema  Schema `json:"schema"`
	Example any    `json:"example,omitempty"`
}

type RequestBody struct {
	Description string           `json:"description,omitempty"`
	Required    bool             `json:"required"`
	Content     map[string]Media `json:"content"`
}

type Header struct {
	Description string `json:"description,omitempty"`
	Schema      Schema `json:"schema,omitempty"`
}

type Response struct {
	Description string            `json:"description"`
	Content     map[string]Media  `json:"content,omitempty"`
	Headers     map[string]Header `json:"headers,omitempty"`
}

type SecurityRequirement map[string][]string

type SecurityScheme struct {
	Type             string         `json:"type"`
	Description      string         `json:"description,omitempty"`
	Scheme           string         `json:"scheme,omitempty"`
	BearerFormat     string         `json:"bearerFormat,omitempty"`
	In               string         `json:"in,omitempty"`
	Name             string         `json:"name,omitempty"`
	OpenIDConnectURL string         `json:"openIdConnectUrl,omitempty"`
	Flows            map[string]any `json:"flows,omitempty"`
}

type Operation struct {
	ID          string                 `json:"operationId,omitempty"`
	Tags        []string               `json:"tags,omitempty"`
	Summary     string                 `json:"summary,omitempty"`
	Description string                 `json:"description,omitempty"`
	Parameters  []Parameter            `json:"parameters,omitempty"`
	RequestBody *RequestBody           `json:"requestBody,omitempty"`
	Responses   map[string]Response    `json:"responses"`
	Security    *[]SecurityRequirement `json:"security,omitempty"`
	Deprecated  bool                   `json:"deprecated,omitempty"`

	source *OperationSource
}

type PathItem struct {
	Summary     string      `json:"summary,omitempty"`
	Description string      `json:"description,omitempty"`
	Parameters  []Parameter `json:"parameters,omitempty"`
	Get         *Operation  `json:"get,omitempty"`
	Post        *Operation  `json:"post,omitempty"`
	Put         *Operation  `json:"put,omitempty"`
	Patch       *Operation  `json:"patch,omitempty"`
	Delete      *Operation  `json:"delete,omitempty"`
	Head        *Operation  `json:"head,omitempty"`
	Options     *Operation  `json:"options,omitempty"`
	Trace       *Operation  `json:"trace,omitempty"`
}

type Components struct {
	Schemas         map[string]Schema         `json:"schemas"`
	Parameters      map[string]Parameter      `json:"parameters"`
	Responses       map[string]Response       `json:"responses"`
	RequestBodies   map[string]RequestBody    `json:"requestBodies"`
	SecuritySchemes map[string]SecurityScheme `json:"securitySchemes"`
}

type Tag struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

type Spec struct {
	Info       Info                  `json:"info"`
	Servers    []Server              `json:"servers,omitempty"`
	Paths      map[string]PathItem   `json:"paths"`
	Components Components            `json:"components"`
	Security   []SecurityRequirement `json:"security,omitempty"`
	Tags       []Tag                 `json:"tags,omitempty"`
}

type Document struct {
	OpenAPI string `json:"openapi"`
	Spec
}

var routeParameter = regexp.MustCompile(`:([A-Za-z0-9_]+)`)

func NormalizePath(path string) string { return routeParameter.ReplaceAllString(path, `{$1}`) }

func Define(spec Spec) (*Document, error) {
	if strings.TrimSpace(spec.Info.Title) == "" || strings.TrimSpace(spec.Info.Version) == "" {
		return nil, errors.New("openapi: info title and version are required")
	}
	paths := make(map[string]PathItem, len(spec.Paths))
	for path, operations := range spec.Paths {
		path = NormalizePath(path)
		if _, exists := paths[path]; exists {
			return nil, errors.New("openapi: duplicate normalized path")
		}
		paths[path] = operations
	}
	spec.Paths = paths
	spec.Components.Schemas = cloneMap(spec.Components.Schemas)
	spec.Components.Parameters = cloneMap(spec.Components.Parameters)
	spec.Components.Responses = cloneMap(spec.Components.Responses)
	spec.Components.RequestBodies = cloneMap(spec.Components.RequestBodies)
	spec.Components.SecuritySchemes = cloneMap(spec.Components.SecuritySchemes)
	document := &Document{OpenAPI: "3.1.0", Spec: spec}
	for path, item := range paths {
		for _, method := range []**Operation{&item.Get, &item.Post, &item.Put, &item.Patch, &item.Delete, &item.Head, &item.Options, &item.Trace} {
			if *method != nil {
				operation := document.bindSource(**method)
				*method = &operation
			}
		}
		paths[path] = item
	}
	return document, nil
}

func (doc *Document) bindSource(operation Operation) Operation {
	source, _ := GetOperationSource(operation)
	source.Document = doc
	return AttachOperationSource(operation, source)
}

func cloneMap[V any](input map[string]V) map[string]V {
	if input == nil {
		return map[string]V{}
	}
	return maps.Clone(input)
}

func (doc *Document) AddOperation(path, method string, operation Operation) error {
	path = NormalizePath(path)
	if !strings.HasPrefix(path, "/") || strings.ContainsAny(path, "?#\r\n") {
		return errors.New("openapi: route path is invalid")
	}
	item := doc.Paths[path]
	var slot **Operation
	switch strings.ToLower(method) {
	case "get":
		slot = &item.Get
	case "post":
		slot = &item.Post
	case "put":
		slot = &item.Put
	case "patch":
		slot = &item.Patch
	case "delete":
		slot = &item.Delete
	case "head":
		slot = &item.Head
	case "options":
		slot = &item.Options
	case "trace":
		slot = &item.Trace
	default:
		return errors.New("openapi: route method is invalid")
	}
	operation = doc.bindSource(operation)
	*slot = &operation
	if doc.Paths == nil {
		doc.Paths = map[string]PathItem{}
	}
	doc.Paths[path] = item
	return nil
}

type Request struct {
	Params          Schema
	Query           Schema
	Headers         Schema
	Body            Schema
	BodyContentType string
	BodyDescription string
	native          NativeSchemas
}

type ResponseInput struct {
	Description string
	Body        Schema
	ContentType string
	Headers     map[string]Header
}

type Route struct {
	Method, Path string
	OperationID  string
	Tags         []string
	Summary      string
	Description  string
	Security     *[]SecurityRequirement
	Deprecated   bool
	Request      *Request
	Responses    map[string]ResponseInput
}

func (doc *Document) AddRoute(route Route) error {
	return doc.AddOperation(route.Path, route.Method, RouteToOperation(route))
}

func RouteToOperation(route Route) Operation {
	operation := Operation{ID: route.OperationID, Tags: slices.Clone(route.Tags), Summary: route.Summary,
		Description: route.Description, Security: route.Security, Deprecated: route.Deprecated,
		Responses: make(map[string]Response, len(route.Responses))}
	for code, spec := range route.Responses {
		response := Response{Description: defaultString(spec.Description, "OK"), Headers: cloneMap(spec.Headers)}
		if spec.Body != nil {
			response.Content = map[string]Media{defaultString(spec.ContentType, "application/json"): {Schema: spec.Body}}
		}
		operation.Responses[code] = response
	}
	if len(operation.Responses) == 0 {
		operation.Responses["200"] = Response{Description: "OK"}
	}
	if route.Request != nil {
		source := route.Request
		operation = AttachOperationSource(operation, OperationSource{Request: *source})
		operation.Parameters = append(operation.Parameters, schemaParameters(source.Params, "path")...)
		operation.Parameters = append(operation.Parameters, schemaParameters(source.Query, "query")...)
		operation.Parameters = append(operation.Parameters, schemaParameters(source.Headers, "header")...)
		if source.Body != nil {
			operation.RequestBody = &RequestBody{Required: true, Description: source.BodyDescription,
				Content: map[string]Media{defaultString(source.BodyContentType, "application/json"): {Schema: source.Body}}}
		}
	}
	return operation
}

func schemaParameters(schema Schema, where string) []Parameter {
	if schema["type"] != "object" {
		return nil
	}
	properties := schemaProperties(schema["properties"])
	required := make(map[string]bool)
	switch names := schema["required"].(type) {
	case []string:
		for _, name := range names {
			required[name] = true
		}
	case []any:
		for _, name := range names {
			if value, ok := name.(string); ok {
				required[value] = true
			}
		}
	}
	parameters := make([]Parameter, 0, len(properties))
	for _, name := range slices.Sorted(maps.Keys(properties)) {
		prop := properties[name]
		description, _ := prop["description"].(string)
		parameters = append(parameters, Parameter{Name: name, In: where, Required: where == "path" || required[name], Schema: prop, Description: description})
	}
	return parameters
}

func schemaProperties(raw any) map[string]Schema {
	switch properties := raw.(type) {
	case map[string]Schema:
		return properties
	case Schema:
		return schemaProperties(map[string]any(properties))
	case map[string]any:
		result := make(map[string]Schema, len(properties))
		for name, value := range properties {
			switch schema := value.(type) {
			case Schema:
				result[name] = schema
			case map[string]any:
				result[name] = Schema(schema)
			}
		}
		return result
	default:
		return nil
	}
}

func defaultString(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}
