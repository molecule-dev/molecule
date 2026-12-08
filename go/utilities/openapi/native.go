package openapi

import "github.com/molecule-dev/molecule/go/utilities/validation"

// SchemaParser exports a document schema and normalizes input using the same rules.
type SchemaParser interface {
	SchemaExporter
	Parse(any) (any, []validation.Issue)
}

// NativeSchemas supplies optional application validation for individual request sections.
// Params, Query, and Headers parsers return a map of the normalized values.
type NativeSchemas struct {
	Params, Query, Headers, Body SchemaParser
}

// WithNativeSchemas returns a request with both the exported schemas and native parsers.
func (request Request) WithNativeSchemas(source NativeSchemas) (Request, error) {
	for _, section := range []struct {
		parse SchemaParser
		shape *Schema
	}{{source.Params, &request.Params}, {source.Query, &request.Query}, {source.Headers, &request.Headers}, {source.Body, &request.Body}} {
		if section.parse == nil {
			continue
		}
		schema, err := ToJSONSchema(section.parse)
		if err != nil {
			return Request{}, err
		}
		*section.shape = schema
	}
	request.native = source
	return request, nil
}

func parseNative(issues *[]Issue, section string, parser SchemaParser, value any) (any, bool) {
	result, errors := parser.Parse(value)
	for _, failure := range errors {
		if len(*issues) >= 256 {
			break
		}
		*issues = append(*issues, Issue{In: section, Path: failure.Field, Message: failure.Message, Code: failure.Code})
	}
	return result, len(errors) == 0
}
