package httpmiddleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/logger"
)

func TestCustomCORSContract(t *testing.T) {
	if _, err := NewCORS(CORSOptions{AllowAnyOrigin: true, Credentials: true}); err == nil {
		t.Fatal("credentialed CORS accepted a wildcard")
	}
	policy, err := NewCORS(CORSOptions{Origins: []string{"https://go-frontend.example.invalid", "capacitor://localhost"},
		OriginPatterns: []*regexp.Regexp{regexp.MustCompile(`^https://go-preview-[0-9]+\.example\.invalid$`)},
		AllowOrigin: func(_ *http.Request, origin string) (bool, error) {
			return origin == "https://go-trusted.example.invalid", nil
		},
		Credentials: true, Methods: []string{"POST"}, AllowedHeaders: []string{"X-Go-Trace"}, ExposedHeaders: []string{"X-Go-Response"}, MaxAge: 60, OptionsSuccessStatus: 200})
	if err != nil {
		t.Fatal(err)
	}
	nextCount := 0
	handler := policy(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { nextCount++; w.WriteHeader(http.StatusAccepted) }))
	call := func(verb, origin, method, headers string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(verb, "https://go-api.example.invalid/api", nil)
		r.Header.Set("Origin", origin)
		r.Header.Set("Access-Control-Request-Method", method)
		r.Header.Set("Access-Control-Request-Headers", headers)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	response := call("OPTIONS", "https://go-frontend.example.invalid", "POST", "x-go-trace")
	if response.Code != 200 || response.Header().Get("Access-Control-Allow-Origin") != "https://go-frontend.example.invalid" ||
		response.Header().Get("Access-Control-Allow-Credentials") != "true" || response.Header().Get("Access-Control-Allow-Methods") != "POST" ||
		response.Header().Get("Access-Control-Max-Age") != "60" || response.Header().Get("Access-Control-Expose-Headers") != "X-Go-Response" || nextCount != 0 {
		t.Fatal("configured CORS preflight did not emit the bounded credential and header policy")
	}
	for _, input := range []struct{ origin, method, headers string }{
		{"https://other.example.invalid", "POST", "X-Go-Trace"},
		{"https://go-frontend.example.invalid", "DELETE", "X-Go-Trace"},
		{"https://go-frontend.example.invalid", "POST", "Authorization"},
	} {
		if response := call("OPTIONS", input.origin, input.method, input.headers); response.Code != 403 || response.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatal("CORS admitted an unapproved origin, method or header")
		}
	}
	for _, origin := range []string{"capacitor://localhost", "https://go-preview-17.example.invalid", "https://go-trusted.example.invalid", "https://go-api.example.invalid"} {
		if response := call("POST", origin, "", ""); response.Code != 202 || response.Header().Get("Access-Control-Allow-Origin") != origin {
			t.Fatal("an explicitly trusted app, pattern, callback, or same origin was rejected")
		}
	}
}

type recordingLog struct {
	records []struct {
		level  logger.Level
		fields map[string]any
	}
}

func (l *recordingLog) Log(_ context.Context, level logger.Level, _ string, fields ...logger.Field) {
	record := make(map[string]any, len(fields))
	for _, field := range fields {
		record[field.Key] = field.Value
	}
	l.records = append(l.records, struct {
		level  logger.Level
		fields map[string]any
	}{level, record})
}

func TestRequestLoggingFactory(t *testing.T) {
	clock := time.Unix(0, 0)
	transport := &recordingLog{}
	router := chi.NewRouter()
	router.Use(NewRequestLog(transport, RequestLoggingOptions{ExcludePaths: []string{"/go-ignored"},
		Clock:      func() time.Time { clock = clock.Add(8 * time.Millisecond); return clock },
		BaseFields: map[string]any{"app": "go-project", "authorization": "go-synthetic-private"},
		ResolveFields: func(r *http.Request, status int) map[string]any {
			if status == 500 {
				panic("go-resolver failure")
			}
			return map[string]any{"requestId": "go-request-id", "status": 200, "query": r.URL.RawQuery}
		}}))
	router.Get("/go-ignored", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	router.Get("/go-resource/{id}", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "go-failure") {
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(404)
	})
	for _, route := range []string{"/go-ignored", "/go-resource/go-probe?token=go-synthetic-private", "/go-resource/go-failure"} {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", route, nil))
	}
	if len(transport.records) != 2 {
		t.Fatal("exact request-log exclusions did not apply")
	}
	first, last := transport.records[0], transport.records[1]
	if first.level != logger.Warn || last.level != logger.Error || first.fields["status"] != 404 || first.fields["app"] != "go-project" ||
		first.fields["event"] != "http.request" || first.fields["route"] != "/go-resource/{id}" || first.fields["duration_ms"] != int64(8) ||
		first.fields["requestId"] != "go-request-id" || first.fields["query"] != nil || first.fields["authorization"] != nil || last.fields["status"] != 500 {
		t.Fatal("request log lost severity, stable route, safe fields or a resolver failure")
	}
}
