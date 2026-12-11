package mockserver

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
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
	if status, body, _ := call("GET", count+"?_state=empty&_status=0xca&_delay=0.5", "", ""); status != 202 || body != `{"count":0}` {
		t.Fatal("numeric request controls did not match the TypeScript mock middleware")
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
	if status, _, headers := call("OPTIONS", count, "", ""); status != 204 || !strings.Contains(headers.Get("Access-Control-Allow-Headers"), "Authorization") || headers.Get("Access-Control-Max-Age") != "86400" {
		t.Fatal("preflight did not publish the authentication and cache headers")
	}
	if status, body, headers := call("GET", "/api/go-missing?_state=empty&_status=418&_delay=60000", "", ""); status != 200 || body != `[]` || headers.Get("X-Mock-Unmatched") != "true" {
		t.Fatal("the missing endpoint fallback lost its explicit marker or ignored fallback policy")
	}
	if err := server.SetState("GET", count, State{Name: Empty, NoDelay: true}); err != nil {
		t.Fatal(err)
	}
	if status, body, headers := call("GET", count+"?_state=go-invalid&_status=202&_delay=60000", "", ""); status != 202 || body != `{"count":0}` || headers.Get("X-Mock-Invalid-State") != "go-invalid" {
		t.Fatal("endpoint override did not inherit the request status and diagnostics")
	}
}

func TestFixtureResponseStateUtilities(t *testing.T) {
	fixture := Fixture{Success: map[string]string{"id": "go-created"}, Empty: []string{}, Error: "go-fixture failed"}
	for _, item := range []struct {
		name, method, body string
		status             int
	}{
		{"\ufeffSUCCESS", http.MethodPost, `{"id":"go-created"}`, 201},
		{"go-unknown", http.MethodDelete, "", 204},
		{"EMPTY", http.MethodGet, `[]`, 200},
		{"error", http.MethodGet, `{"error":"go-fixture failed"}`, 500},
		{"UNAUTHORIZED", http.MethodGet, `{"error":"Unauthorized"}`, 401},
	} {
		state := ParseState(item.name)
		if status := ResponseStatus(state, item.method); status != item.status {
			t.Fatalf("unexpected %s status: %d", item.name, status)
		}
		body, err := ResponseBody(state, item.method, fixture)
		if err != nil || string(body) != item.body {
			t.Fatalf("unexpected %s response body: %s, %v", item.name, body, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := ApplyDelay(ctx, State{Delay: time.Hour}); !errors.Is(err, context.Canceled) {
		t.Fatal("the request context did not cancel the simulated delay")
	}
}

func TestLoadFixtureDirectoryOverHTTP(t *testing.T) {
	directory := t.TempDir()
	write := func(name, data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(directory, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("users.json", `[{"id":"go-owner","email":"go-owner@example.invalid"}]`)
	write("profile.json", `{"name":"go-fixture"}`)
	write("admin.json", `{"users":[{"id":"go-admin"}],"dashboard":{"users":2}}`)
	write("reports.json", `{"balance":[1,2],"analytics/count":{"count":2}}`)
	write("storefront.json", `{"featured":["go-product"]}`)
	write("cart.json", `[{"quantity":2,"product":{"price":750}},{"product":{"price":500}}]`)
	write("README.md", "go fixture documentation")
	server, err := Start(t.Context(), Config{AppType: "go-fixture-app", FixturesPath: directory})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close(t.Context())
	client := &http.Client{Timeout: 3 * time.Second}
	request := func(method, path string, status int) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != status || res.Header.Get("X-Mock-Unmatched") != "" {
			t.Fatalf("%s %s did not match the loaded fixture, status %d", method, path, res.StatusCode)
		}
		return body
	}
	for _, probe := range []struct {
		method, path, expected string
		status                 int
	}{
		{"GET", "/health", `"appType":"go-fixture-app"`, 200},
		{"GET", "/api/users", `"id":"go-owner"`, 200},
		{"GET", "/api/profile/go-id?_state=empty", "", 200},
		{"POST", "/api/users", `"id":"go-owner"`, 201},
		{"PUT", "/api/users/go-id", `"id":"go-owner"`, 200},
		{"PATCH", "/api/admin/users/go-id", `"id":"go-admin"`, 200},
		{"DELETE", "/api/users/go-id?_status=202", "", 202},
		{"GET", "/api/reports/balance?_state=empty", `[]`, 200},
		{"GET", "/api/analytics/count", `"count":2`, 200},
		{"GET", "/api/admin/dashboard", `"users":2`, 200},
		{"GET", "/api/storefront/featured", `"go-product"`, 200},
		{"POST", "/api/cart/promo?_state=error", `"error":"Invalid promo code"`, 500},
	} {
		body := string(request(probe.method, probe.path, probe.status))
		if probe.expected == "" && body != "" || !strings.Contains(body, probe.expected) {
			t.Errorf("%s %s returned the wrong fixture body: %q", probe.method, probe.path, body)
		}
	}
	var promo struct {
		Subtotal, Shipping, Tax, Total, Discount float64
		PromoApplied                             bool
	}
	if err := json.Unmarshal(request("POST", "/api/cart/promo", 201), &promo); err != nil || !promo.PromoApplied || promo.Subtotal != 2000 || promo.Shipping != 500 || promo.Tax != 160 || promo.Total != 2660 || promo.Discount != 200 {
		t.Fatal("cart fixture totals or promo shape differ from the storefront contract")
	}
	write("users.json", `[{"id":"go-updated"}]`)
	loaded, err := LoadFixtures(directory)
	if err != nil {
		t.Fatal(err)
	}
	for _, fixture := range loaded {
		if fixture.Method == "GET" && fixture.Path == "/api/users" {
			data, err := json.Marshal(fixture.Success)
			if err != nil || string(data) != `[{"id":"go-updated"}]` {
				t.Fatal("fixture directory served stale JSON after a reload")
			}
		}
	}
	write("go-invalid.json", `{"key":}`)
	if _, err := LoadFixtures(directory); err == nil || !strings.Contains(err.Error(), "go-invalid.json") {
		t.Fatal("malformed fixture was accepted without an actionable diagnostic")
	}
}
