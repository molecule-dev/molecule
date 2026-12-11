package resource_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/infrastructure/resource"
)

func TestStructuredResourceHandlerMappings(t *testing.T) {
	shared := http.Header{"X-Resource-Contract": {"original"}}
	checks := 0
	handler := func(r *http.Request) (*resource.Response, error) {
		checks++
		if chi.URLParam(r, "id") != "go-test" || r.Header.Get("X-Original") != "present" || r.URL.Query().Get("mapped") != "yes" {
			t.Fatal("wire mapping discarded the route context, headers, or mapped query")
		}
		var body struct{ Name string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		if body.Name == "" {
			return &resource.Response{StatusCode: 422, Headers: shared, Body: map[string]string{"errorKey": "resource.error.validationFailed"}}, nil
		}
		return &resource.Response{StatusCode: 201, Headers: shared, Body: body.Name}, nil
	}
	options := resource.HandlerOptions{
		MapRequest: func(r *http.Request) (resource.RequestMapping, error) {
			if r.URL.Query().Get("filter") == "missing" {
				return resource.RequestMapping{Response: &resource.Response{StatusCode: 404, Body: map[string]string{"errorKey": "resource.error.notFound"}}}, nil
			}
			var outer struct{ Entry json.RawMessage }
			if err := json.NewDecoder(r.Body).Decode(&outer); err != nil {
				return resource.RequestMapping{}, err
			}
			r.Body = httptest.NewRequest(http.MethodPost, "/", strings.NewReader(string(outer.Entry))).Body
			r.URL.RawQuery = "mapped=yes"
			return resource.RequestMapping{Request: r}, nil
		},
		MapResponse: func(response resource.Response, r *http.Request) (resource.Response, error) {
			if response.Headers == nil {
				response.Headers = make(http.Header)
			}
			response.Headers.Set("X-Mapped", r.URL.Query().Get("mapped"))
			response.Headers.Set("X-Resource-Contract", "mapped")
			if response.StatusCode == http.StatusCreated {
				response.Body = map[string]any{"entry": response.Body}
			}
			return response, nil
		},
	}
	router := chi.NewRouter()
	router.With(resource.CreateRequestHandler(handler, options)).Post("/entries/{id}", func(http.ResponseWriter, *http.Request) {
		t.Fatal("a mapped response fell through")
	})
	for _, tc := range []struct {
		path, payload, body, mapped string
		status                      int
	}{
		{"/entries/go-test?filter=present", `{"entry":{"name":"go-example"}}`, `{"entry":"go-example"}`, "yes", 201},
		{"/entries/go-test", `{"entry":{"name":""}}`, `{"errorKey":"resource.error.validationFailed"}`, "yes", 422},
		{"/entries/go-test?filter=missing", ``, `{"errorKey":"resource.error.notFound"}`, "", 404},
	} {
		response := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.payload))
		request.Header.Set("X-Original", "present")
		router.ServeHTTP(response, request)
		if response.Code != tc.status || response.Body.String() != tc.body || response.Header().Get("X-Mapped") != tc.mapped || response.Header().Get("X-Resource-Contract") != "mapped" {
			t.Fatalf("unexpected mapped response %d %s", response.Code, response.Body.String())
		}
		if request.URL.Query().Has("mapped") || request.Header.Get("X-Original") != "present" {
			t.Fatal("the adapter mutated the original request")
		}
	}
	if checks != 2 || shared.Get("X-Resource-Contract") != "original" {
		t.Fatal("an early response ran the handler or the mapper mutated shared headers")
	}
}

func TestStructuredResourceHandlerHTTPBoundary(t *testing.T) {
	const private = "go-private-error-detail"
	for _, tc := range []struct {
		name, method, contentType, body string
		response                        *resource.Response
		err                             error
		status                          int
	}{
		{"fall through", http.MethodGet, "text/plain; charset=utf-8", "fallback", nil, nil, 202},
		{"HTML requires explicit content type", http.MethodGet, "text/plain; charset=utf-8", "<b>text</b>", &resource.Response{StatusCode: 200, Body: "<b>text</b>"}, nil, 200},
		{"head", http.MethodHead, "application/octet-stream", "", &resource.Response{StatusCode: 200, Body: []byte{1, 2}}, nil, 200},
		{"no content", http.MethodDelete, "", "", &resource.Response{StatusCode: 204, Body: make(chan struct{})}, nil, 204},
		{"error", http.MethodGet, "application/json; charset=utf-8", `{"error":"Unknown error.","errorKey":"resource.error.unknownError"}`, nil, errors.New(private), 500},
		{"encode first", http.MethodGet, "application/json; charset=utf-8", `{"error":"Unknown error.","errorKey":"resource.error.unknownError"}`, &resource.Response{StatusCode: 201, Headers: http.Header{"X-Private": {private}}, Body: make(chan struct{})}, nil, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			maps := 0
			middleware := resource.CreateRequestHandler(func(*http.Request) (*resource.Response, error) {
				return tc.response, tc.err
			}, resource.HandlerOptions{MapResponse: func(response resource.Response, _ *http.Request) (resource.Response, error) {
				maps++
				return response, nil
			}})
			next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.WriteHeader(202)
				_, _ = w.Write([]byte("fallback"))
			})
			recorder := httptest.NewRecorder()
			middleware(next).ServeHTTP(recorder, httptest.NewRequest(tc.method, "/entries", nil))
			if recorder.Code != tc.status || recorder.Body.String() != tc.body || recorder.Header().Get("Content-Type") != tc.contentType || recorder.Header().Get("X-Private") != "" {
				t.Fatalf("unexpected HTTP boundary response %d %s", recorder.Code, recorder.Body.String())
			}
			if tc.response == nil && maps != 0 || tc.response != nil && maps != 1 {
				t.Fatal("response mapper ran the wrong number of times")
			}
			if tc.method == http.MethodHead && recorder.Header().Get("Content-Length") != "2" {
				t.Fatal("HEAD lost the selected representation length")
			}
		})
	}
}

func TestStructuredResourceRouteHelpers(t *testing.T) {
	if value, ok := resource.QueryString("  go-query  "); !ok || value != "go-query" {
		t.Fatal("query string did not use the trimmed public value")
	}
	if value, ok := resource.QueryString("\ufeff go-query \u2003"); !ok || value != "go-query" {
		t.Fatal("query string did not trim the published whitespace characters")
	}
	if value, ok := resource.QueryString(" \u0085 "); !ok || value != "\u0085" {
		t.Fatal("query string trimmed a character outside the published whitespace set")
	}
	if limit, ok := resource.QueryLimit(" 1000rows", 0); !ok || limit != resource.DefaultMaxListLimit {
		t.Fatal("query limit did not clamp the decimal prefix")
	}
	if offset, ok := resource.QueryOffset(" -20.5"); !ok || offset != 0 {
		t.Fatal("query offset did not clamp the signed decimal prefix")
	}
	if _, ok := resource.QueryOffset("no offset"); ok {
		t.Fatal("an absent numeric query prefix was accepted")
	}
	type principalKey struct{}
	secure := resource.AuthenticateRoute(func(r *http.Request) string {
		id, _ := r.Context().Value(principalKey{}).(string)
		return id
	})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	request := httptest.NewRequest(http.MethodDelete, "/entries/go-private", nil)
	response := httptest.NewRecorder()
	secure.ServeHTTP(response, request)
	if response.Code != 401 || response.Body.String() != `{"error":"Unauthorized.","errorKey":"resource.error.unauthorized"}` {
		t.Fatal("the resource authentication middleware did not deny an anonymous request")
	}
	request = request.WithContext(context.WithValue(request.Context(), principalKey{}, "go-test-actor"))
	response = httptest.NewRecorder()
	secure.ServeHTTP(response, request)
	if response.Code != 204 {
		t.Fatal("the verified actor did not reach the resource route")
	}
}
