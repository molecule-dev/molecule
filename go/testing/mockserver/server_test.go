package mockserver

import (
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestFixtureServerStatesOverHTTP(t *testing.T) {
	server, err := Start(t.Context(), Config{Fixtures: []Fixture{
		{Method: "GET", Path: "/go-resources/:id", Success: map[string]string{"type": "go-generic"}, Empty: []string{}},
		{Method: "GET", Path: "/go-resources/count", Success: map[string]int{"count": 3}, Empty: map[string]int{"count": 0}, Error: "go-count error"},
		{Method: "POST", Path: "/go-resources", Success: map[string]int{"id": 2}},
		{Method: "GET", Path: "/go-docs{/:section}", Success: map[string]string{"section": "go-mock"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close(t.Context())
	location, err := url.Parse(server.URL)
	if err != nil || location.Hostname() != "127.0.0.1" {
		t.Fatal("mock server did not bind loopback by default")
	}
	client := &http.Client{Timeout: 3 * time.Second}
	call := func(method, path, key, value string) (int, string, http.Header) {
		t.Helper()
		request, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if key != "" {
			request.Header.Set(key, value)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal("could not reach the loopback fixture server")
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, string(body), response.Header
	}
	const count = "/api/go-resources/count"
	if status, body, _ := call("GET", count, "", ""); status != 200 || body != `{"count":3}` {
		t.Fatal("parameterized route preempted the static fixture")
	}
	if status, _, _ := call("POST", "/api/go-resources", "", ""); status != 201 {
		t.Fatal("fixture POST did not use create status")
	}
	if status, body, _ := call("DELETE", "/api/go-unknown", "", ""); status != 204 || body != "" {
		t.Fatal("unmatched DELETE did not return an empty body")
	}
	if _, body, _ := call("GET", "/api/go-docs/intro", "", ""); !strings.Contains(body, "go-mock") {
		t.Fatal("optional fixture path group did not match")
	}
	if err := server.SetDefault(State{Name: Unauthorized}); err != nil {
		t.Fatal(err)
	}
	if status, _, _ := call("GET", count, "", ""); status != 401 {
		t.Fatal("new default did not apply at request time")
	}
	if status, body, _ := call("GET", count+"?_state=empty", "X-Mock-State", "error"); status != 200 || body != `{"count":0}` {
		t.Fatal("query and header state precedence was lost")
	}
	if err := server.SetState("GET", "/go-resources/count", State{Name: Error, StatusCode: 503}); err != nil {
		t.Fatal(err)
	}
	if status, body, _ := call("GET", count+"?_state=success", "", ""); status != 503 || !strings.Contains(body, "go-count error") {
		t.Fatal("persistent endpoint override lost to the request")
	}
	server.ClearState("GET", count)
	if status, _, headers := call("GET", count+"?_state=go-bad", "", ""); status != 401 || headers.Get("X-Mock-Invalid-State") != "go-bad" {
		t.Fatal("invalid state did not leave explicit feedback and preserve the fallback")
	}
	if status, _, headers := call("OPTIONS", count, "", ""); status != 204 || headers.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatal("local fixture preflight did not support the browser")
	}
}
