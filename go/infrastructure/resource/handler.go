package resource

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

// Response is the complete HTTP response returned by a resource handler.
type Response struct {
	StatusCode int
	Headers    http.Header
	Body       any
}

// Handler returns a structured response. A nil response with no error falls through.
type Handler func(*http.Request) (*Response, error)

// RequestMapping can replace the request or return an early structured response.
// The zero value keeps the request passed to the mapper.
type RequestMapping struct {
	Request  *http.Request
	Response *Response
}

// HandlerOptions adapts one route's wire format without replacing its handler.
type HandlerOptions struct {
	MapRequest  func(*http.Request) (RequestMapping, error)
	MapResponse func(Response, *http.Request) (Response, error)
}

// AdaptHandler composes request and response mappings without writing to HTTP.
// The response mapper runs for early and handler responses, including errors
// represented as an HTTP response. Fall-through and execution errors pass through.
func AdaptHandler(handler Handler, options HandlerOptions) Handler {
	return func(request *http.Request) (*Response, error) {
		var response *Response
		if options.MapRequest != nil {
			mappedRequest := request.Clone(request.Context())
			mapping, err := options.MapRequest(mappedRequest)
			if err != nil {
				return nil, err
			}
			switch {
			case mapping.Response != nil && mapping.Request != nil:
				return nil, errors.New("resource: select a request override or an early response")
			case mapping.Response != nil:
				response = mapping.Response
			case mapping.Request != nil:
				request = mapping.Request
			default:
				request = mappedRequest
			}
		}
		if response == nil {
			if handler == nil {
				return nil, errors.New("resource: a handler is required")
			}
			var err error
			response, err = handler(request)
			if err != nil || response == nil {
				return nil, err
			}
		}
		if options.MapResponse != nil {
			mapped := *response
			mapped.Headers = response.Headers.Clone()
			mapped, err := options.MapResponse(mapped, request)
			if err != nil {
				return nil, err
			}
			return &mapped, nil
		}
		return response, nil
	}
}

// CreateRequestHandler turns a structured handler into net/http middleware.
// A nil next handler supplies the normal net/http 404 for fall-through.
func CreateRequestHandler(handler Handler, options HandlerOptions) func(http.Handler) http.Handler {
	adapted := AdaptHandler(handler, options)
	return func(next http.Handler) http.Handler {
		if next == nil {
			next = http.NotFoundHandler()
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			response, err := adapted(r)
			if err == nil && response == nil {
				next.ServeHTTP(w, r)
				return
			}
			if err != nil || WriteResponse(w, r, response) != nil {
				httpmiddleware.WriteError(w, http.StatusInternalServerError, "resource.error.unknownError", "Unknown error.")
			}
		})
	}
}

// WriteResponse serializes a structured response after validating its status and body.
func WriteResponse(w http.ResponseWriter, request *http.Request, response *Response) error {
	if response == nil {
		return errors.New("resource: expected a response")
	}
	status := response.StatusCode
	if status < 200 || status > 599 {
		return errors.New("resource: expected a final HTTP status code")
	}
	var body []byte
	var contentType string
	switch status {
	case http.StatusNoContent, http.StatusResetContent, http.StatusNotModified:
	default:
		switch value := response.Body.(type) {
		case nil:
		case []byte:
			body, contentType = value, "application/octet-stream"
		case string:
			body, contentType = []byte(value), "text/plain; charset=utf-8"
		default:
			var err error
			body, err = json.Marshal(value)
			if err != nil {
				return err
			}
			contentType = "application/json; charset=utf-8"
		}
	}
	for key, values := range response.Headers {
		w.Header()[http.CanonicalHeaderKey(key)] = append([]string(nil), values...)
	}
	if contentType != "" {
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", contentType)
		}
	} else if status == http.StatusNoContent || status == http.StatusNotModified || status == http.StatusResetContent {
		w.Header().Del("Content-Type")
	}
	if status == http.StatusNoContent || status == http.StatusNotModified {
		w.Header().Del("Content-Length")
	} else {
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	}
	w.WriteHeader(status)
	if (request == nil || request.Method != http.MethodHead) && len(body) != 0 {
		// Headers have already been sent. A write error normally means the client disconnected.
		_, _ = w.Write(body)
	}
	return nil
}
