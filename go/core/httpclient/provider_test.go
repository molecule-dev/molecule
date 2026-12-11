package httpclient_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixtureClient func(context.Context, httpclient.Request) (httpclient.Response, error)

func (fixture fixtureClient) Do(ctx context.Context, req httpclient.Request) (httpclient.Response, error) {
	return fixture(ctx, req)
}

func TestScopedHTTPNativeFallbackAndVerbs(t *testing.T) {
	registry := new(bond.Registry)
	if err := bond.RegisterNamed[httpclient.Client](registry, httpclient.Category, "go-alternate", fixtureClient(func(context.Context, httpclient.Request) (httpclient.Response, error) {
		return httpclient.Response{}, errors.New("named provider became the default")
	})); err != nil || httpclient.HasClient(registry) {
		t.Fatal("a named HTTP provider prevented the intended native fallback")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/go-api/check" || req.URL.Query().Get("filter") != "go value" {
			t.Error("native fallback changed the relative URL or query parameter")
		}
		if req.Method == http.MethodGet {
			if req.ContentLength != 0 {
				t.Error("GET helper sent a caller's unused body")
			}
		} else {
			var body map[string]string
			if req.Header.Get("Content-Type") != "application/json" || json.NewDecoder(req.Body).Decode(&body) != nil || body["tag"] != "go-body" {
				t.Error("native fallback did not preserve the JSON format or payload")
			}
		}
		w.Header().Set("X-Go-Method", req.Method)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"accepted":true}`))
	}))
	t.Cleanup(server.Close)
	input := httpclient.Request{URL: "check", BaseURL: server.URL + "/go-api/", Query: url.Values{"filter": {"go value"}},
		Body: map[string]string{"tag": "go-body"}}
	for verb, method := range map[string]func(context.Context, *bond.Registry, httpclient.Request) (httpclient.Response, error){
		"GET": httpclient.Get, "POST": httpclient.Post, "PUT": httpclient.Put, "PATCH": httpclient.Patch, "DELETE": httpclient.Delete,
	} {
		response, err := method(t.Context(), registry, input)
		if err != nil || response.Status != 202 || response.StatusText != "Accepted" || response.Header.Get("X-Go-Method") != verb ||
			string(response.Body) != `{"accepted":true}` {
			t.Fatal("scoped HTTP facade changed the method, status or response")
		}
	}
	fixture := fixtureClient(func(_ context.Context, req httpclient.Request) (httpclient.Response, error) {
		if req.Method != http.MethodPost || req.BaseURL != input.BaseURL {
			t.Error("the explicit provider did not receive the original request options")
		}
		return httpclient.Response{Status: 204}, nil
	})
	if err := httpclient.SetClient(registry, fixture); err != nil || !httpclient.HasClient(registry) || httpclient.HasClient(new(bond.Registry)) {
		t.Fatal("custom HTTP provider was not scoped to the application")
	}
	if response, err := httpclient.Post(t.Context(), registry, input); err != nil || response.Status != 204 {
		t.Fatal("custom HTTP provider did not replace the default")
	}
}

func TestNativeHTTPRejectsRequestBaseOutsideConfiguredOrigin(t *testing.T) {
	var remoteCalls atomic.Int32
	remote := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { remoteCalls.Add(1) }))
	t.Cleanup(remote.Close)
	client, err := httpclient.NewNative(httpclient.NativeConfig{BaseURL: "https://go-app.example.invalid", Header: http.Header{"Authorization": {"Bearer go-fixture"}}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Do(t.Context(), httpclient.Request{BaseURL: remote.URL, URL: "/go-path"})
	var classified *httpclient.Error
	if !errors.As(err, &classified) || classified.Code != "OUTSIDE_ORIGIN" || remoteCalls.Load() != 0 {
		t.Fatal("a per-request base attempted to send application credentials to another origin")
	}
}
