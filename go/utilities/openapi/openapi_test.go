package openapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestOpenAPIRouteSchemaAndRequestValidation(t *testing.T) {
	contract, err := Define(Spec{Info: Info{Title: "Go test API", Version: "1.0.0"}, Components: Components{
		Schemas: map[string]Schema{"Contact/Details": {
			"type": "object", "required": []string{"email"}, "additionalProperties": false,
			"properties": map[string]Schema{"email": {"type": "string", "format": "email"},
				"referrer": {"type": "string", "nullable": true}, "priority": {"type": "integer", "minimum": 1}},
		}}, SecuritySchemes: map[string]SecurityScheme{"bearer": {Type: "http", Scheme: "bearer"}},
	}})
	if err != nil || contract.OpenAPI != "3.1.0" || contract.Paths == nil || contract.Components.Parameters == nil || contract.Components.Responses == nil {
		t.Fatal("document builder lost the OpenAPI defaults")
	}
	public := []SecurityRequirement{}
	route := Route{Method: "post", Path: "/go-contacts/:id", OperationID: "goUpdateContact", Security: &public,
		Request: &Request{
			Params:  Schema{"type": "object", "properties": map[string]Schema{"id": {"type": "string", "format": "uuid"}}},
			Query:   Schema{"type": "object", "properties": map[string]Schema{"limit": {"type": "integer", "minimum": 1, "maximum": 100}}},
			Headers: Schema{"type": "object", "required": []string{"X-Go-Request"}, "properties": map[string]Schema{"X-Go-Request": {"type": "string", "minLength": 5}}},
			Body:    Schema{"$ref": "#/components/schemas/Contact~1Details"}, BodyDescription: "Go contact values",
		}, Responses: map[string]ResponseInput{"201": {Description: "Created", Body: Schema{"$ref": "#/components/schemas/Contact~1Details"}}}}
	if err := contract.AddRoute(route); err != nil {
		t.Fatal(err)
	}
	if err := contract.AddRoute(Route{Method: "get", Path: "/go-contacts/{id}"}); err != nil {
		t.Fatal(err)
	}
	item := contract.Paths["/go-contacts/{id}"]
	if item.Get == nil || item.Post == nil || item.Get.Responses["200"].Description != "OK" || len(item.Post.Parameters) != 3 ||
		!item.Post.Parameters[0].Required || item.Post.RequestBody == nil || !item.Post.RequestBody.Required ||
		item.Post.Responses["201"].Description != "Created" || item.Post.Security == nil || len(*item.Post.Security) != 0 {
		t.Fatal("route conversion lost method operations, required fields, response or explicit public access")
	}
	validator, err := contract.Compile(*item.Post)
	if err != nil {
		t.Fatal(err)
	}
	value := any(map[string]any{"email": "go-person@example.invalid", "referrer": nil, "priority": 1})
	payload := Payload{Params: map[string]any{"id": "fc708092-a787-4d85-92a5-6015d57db744"}, Query: map[string]any{"limit": 10},
		Headers: map[string]any{"x-Go-ReQuest": "go-123"}, Body: &value, MediaType: "application/json; charset=UTF-8"}
	if result := validator.Validate(payload); !result.Success || result.Data == nil || result.Data.Body == nil {
		t.Fatalf("valid JSON references, header casing or nullable field failed: %+v", result.Errors)
	}
	badBody := any(map[string]any{"email": "go-invalid-email", "bad": "go-not-public"})
	bad := validator.Validate(Payload{Query: map[string]any{"limit": 200}, Headers: map[string]any{"X-Go-Request": "go-1"}, Body: &badBody})
	for _, expected := range []struct{ section, path, code string }{
		{"params", "id", "invalid_type"}, {"query", "limit", "too_big"}, {"headers", "x-go-request", "too_small"},
		{"body", "email", "invalid_string"}, {"body", "", "unrecognized_keys"},
	} {
		found := false
		for _, issue := range bad.Errors {
			if issue.In == expected.section && issue.Path == expected.path && issue.Code == expected.code {
				found = true
			}
			if strings.Contains(issue.Message, "go-invalid-email") || strings.Contains(issue.Message, "go-not-public") {
				t.Fatal("validation errors disclosed request field values")
			}
		}
		if bad.Success || !found {
			t.Fatalf("missing contract issue %+v, got %+v", expected, bad.Errors)
		}
	}
	miss := payload
	miss.MediaType = "text/plain"
	if r := validator.Validate(miss); r.Success || len(r.Errors) != 1 || r.Errors[0].Code != "unsupported_media_type" {
		t.Fatal("unexpected request media type bypassed validation")
	}
	wire, err := json.Marshal(contract)
	if err != nil || !strings.Contains(string(wire), `"security":[]`) {
		t.Fatal("explicit public access did not survive OpenAPI serialization")
	}
	var reconstructed Document
	if err := json.Unmarshal(wire, &reconstructed); err != nil {
		t.Fatal(err)
	}
	yy, err := reconstructed.Compile(*reconstructed.Paths["/go-contacts/{id}"].Post)
	if err != nil || !yy.Validate(payload).Success {
		t.Fatal("serialized OpenAPI parameters could not be compiled independently")
	}
	if _, err := contract.Compile(RouteToOperation(Route{Request: &Request{Body: Schema{"$ref": "https://example.invalid/go-external-schema.json"}}})); !errors.Is(err, ErrSchema) {
		t.Fatal("external schema reference escaped the in-memory compiler")
	}
}

func TestOpenAPIDocumentHTTPMethods(t *testing.T) {
	contract, err := Define(Spec{Info: Info{Title: "Go test document", Version: "1"}})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := Handler(contract, HandlerOptions{Pretty: true})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost} {
		request, err := http.NewRequestWithContext(t.Context(), method, server.URL+"/openapi.json", nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		_ = response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		switch method {
		case http.MethodGet:
			if response.StatusCode != http.StatusOK || !strings.Contains(string(body), "\n  \"openapi\": \"3.1.0\"") || response.Header.Get("Content-Type") != "application/json; charset=utf-8" {
				t.Fatal("schema GET did not serve the complete pretty document")
			}
		case http.MethodHead:
			if response.StatusCode != http.StatusOK || len(body) != 0 || response.ContentLength == 0 {
				t.Fatal("schema HEAD did not preserve GET metadata without a body")
			}
		case http.MethodPost:
			if response.StatusCode != http.StatusMethodNotAllowed || response.Header.Get("Allow") != "GET, HEAD" || string(body) != "Method Not Allowed" {
				t.Fatal("schema HTTP handler did not constrain non-read methods")
			}
		}
	}
}
func TestOpenAPILocalReferencesAndOperationSources(t *testing.T) {
	document, err := Define(Spec{Info: Info{Title: "Go fixture", Version: "1"}, Components: Components{
		RequestBodies: map[string]RequestBody{
			"go-ref/one~": {Content: map[string]Media{
				"application/json": {Schema: Schema{"type": "string", "enum": []string{"go-pending", "go-active"}}},
			}},
		},
	}})
	if err != nil {
		t.Fatal(err)
	}
	const ref = "#/components/requestBodies/go-ref~1one~0/content/application~1json/schema"
	found, ok := ResolveRef(document, ref)
	if !ok || !IsJSONSchema(found) || IsJSONSchema([]any{found}) || IsJSONSchema(Schema{}) || !IsJSONSchema(Schema{"const": nil}) {
		t.Fatal("schema recognition or local reference resolution failed")
	}
	if _, ok := ResolveRef(document, "https://go-unrelated.example/spec#/components"); ok {
		t.Fatal("the local reference helper accepted an external document")
	}
	if value, ok := ResolveRef(document, ref+"/enum/1"); !ok || value != "go-active" {
		t.Fatal("JSON pointer did not resolve the schema's enum entry")
	}
	route := Route{Path: "/go-states", Method: "post", Request: &Request{
		Body: Schema{"$ref": ref}, Query: Schema{"type": "object", "properties": Schema{"go-live": Schema{"type": "boolean"}}},
	}}
	plain := Operation{Responses: map[string]Response{"201": {Description: "Created"}}}
	annotated := AnnotateOperation(route, plain, document)
	if source, ok := GetOperationSource(annotated); !ok || source.Document != document || !IsJSONSchema(source.Body) {
		t.Fatal("the annotated operation lost its native validation source")
	}
	if _, ok := GetOperationSource(plain); ok {
		t.Fatal("annotating an operation unexpectedly changed the original value")
	}
	var valid any = "go-active"
	result, err := ValidateRequest(annotated, Payload{Body: &valid, Query: map[string]any{"go-live": true}})
	if err != nil || !result.Success || result.Data == nil || *result.Data.Body != "go-active" {
		t.Fatalf("local reference validation failed for a valid request: %v", err)
	}
	var invalid any = "go-other"
	result, err = ValidateRequest(annotated, Payload{Body: &invalid, Query: map[string]any{"go-live": "yes"}})
	if err != nil || result.Success || len(result.Errors) != 2 || result.Errors[0].In != "query" || result.Errors[1].In != "body" {
		t.Fatalf("the annotated schemas did not validate their independent request sections: %v", err)
	}
}
