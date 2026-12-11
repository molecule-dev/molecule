// Package fetch provides the native Go equivalent of the Molecule Fetch bond.
package fetch

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type Config = httpclient.NativeConfig

type Client struct{ transport *httpclient.NativeClient }

var _ httpclient.StreamingClient = (*Client)(nil)

// New creates a bounded client with Fetch's default JSON content type.
func New(config Config) (*Client, error) {
	headers := make(http.Header, len(config.Header)+1)
	for name, values := range config.Header {
		for _, value := range values {
			headers.Add(name, value)
		}
	}
	if _, supplied := headers["Content-Type"]; !supplied {
		headers.Set("Content-Type", "application/json")
	}
	config.Header = headers
	config.PreserveBasePath, config.AppendQuery = true, true
	transport, err := httpclient.NewNative(config)
	if err != nil {
		return nil, err
	}
	return &Client{transport: transport}, nil
}

func (c *Client) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	if !validBody(request) {
		return httpclient.Response{}, &httpclient.Error{Code: "INVALID_BODY"}
	}
	return c.transport.Do(ctx, request)
}

func (c *Client) Open(ctx context.Context, request httpclient.Request) (httpclient.StreamResponse, error) {
	if !validBody(request) {
		return httpclient.StreamResponse{}, &httpclient.Error{Code: "INVALID_BODY"}
	}
	return c.transport.Open(ctx, request)
}

func validBody(request httpclient.Request) bool {
	return request.Body == nil || request.Method != "" && !strings.EqualFold(request.Method, http.MethodGet) &&
		!strings.EqualFold(request.Method, http.MethodHead)
}

// JSON decodes a bounded Fetch response. Empty successful bodies yield the zero value.
func JSON[T any](ctx context.Context, client *Client, request httpclient.Request) (T, httpclient.Response, error) {
	var value T
	response, err := client.Do(ctx, request)
	if err != nil || len(response.Body) == 0 {
		return value, response, err
	}
	if json.Unmarshal(response.Body, &value) != nil {
		var zero T
		return zero, response, &httpclient.Error{Code: "INVALID_JSON", Status: response.Status}
	}
	return value, response, nil
}
