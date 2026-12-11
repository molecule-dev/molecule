// Package httpclient defines outbound HTTP transport for provider bonds.
package httpclient

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// Category is the HTTP client bond category.
const Category = "http"

// Request is a scoped HTTP operation with optional headers, query, and body.
type Request struct {
	Method  string
	URL     string
	BaseURL string
	Header  http.Header
	Query   url.Values
	Body    any
	Timeout time.Duration
}

// Response contains the bounded HTTP wire data and response metadata.
type Response struct {
	Status     int
	StatusText string
	Header     http.Header
	Body       []byte
}

// Client executes a request using its injected transport.
type Client interface {
	Do(context.Context, Request) (Response, error)
}

type RequestInterceptor func(context.Context, Request) (Request, error)
type ResponseInterceptor func(context.Context, Response) (Response, error)
type ErrorInterceptor func(context.Context, error) error

// StreamResponse owns the response stream. Close it once reading finishes.
type StreamResponse struct {
	Status     int
	StatusText string
	Header     http.Header
	Body       io.ReadCloser
}

// StreamingClient supports consumers whose responses arrive incrementally.
type StreamingClient interface {
	Client
	Open(context.Context, Request) (StreamResponse, error)
}

// Error classifies transport failures without exposing request URLs or payloads.
type Error struct {
	Code    string
	Status  int
	Aborted bool
	Timeout bool
	Cause   error
}

func (e *Error) Error() string {
	if e.Status != 0 {
		return fmt.Sprintf("http client: %s (%d)", e.Code, e.Status)
	}
	return "http client: " + e.Code
}

func (e *Error) Unwrap() error { return e.Cause }

// JSON performs a request and decodes the resulting JSON into a typed response.
func JSON[T any](ctx context.Context, client Client, request Request) (T, Response, error) {
	var value T
	resp, err := client.Do(ctx, request)
	if err != nil {
		return value, resp, err
	}
	if err = json.Unmarshal(resp.Body, &value); err != nil {
		return value, resp, &Error{Code: "INVALID_JSON", Status: resp.Status}
	}
	return value, resp, nil
}
