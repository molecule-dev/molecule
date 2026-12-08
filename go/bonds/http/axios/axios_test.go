package axios_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/http/axios"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestAxiosOrderedInterceptorsAndChildDefaults(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-api/error" {
			http.Error(w, "go-upstream-refusal", http.StatusForbidden)
			return
		}
		if r.URL.Path != "/go-api/value" {
			t.Error("Axios lost the configured base path")
		}
		_, _ = fmt.Fprintf(w, "%s:%s", r.Header.Get("X-Default"), r.URL.Query().Get("go-step"))
	}))
	defer server.Close()
	client, err := axios.New(axios.Config{NativeConfig: httpclient.NativeConfig{BaseURL: server.URL + "/go-api",
		Header: http.Header{"X-Default": {"go-parent"}}}})
	if err != nil {
		t.Fatal(err)
	}
	var calls []string
	remove := client.AddRequestInterceptor(func(_ context.Context, req httpclient.Request) (httpclient.Request, error) {
		calls = append(calls, "request-first")
		req.Query.Set("go-step", "first")
		return req, nil
	})
	client.AddRequestInterceptor(func(_ context.Context, req httpclient.Request) (httpclient.Request, error) {
		calls = append(calls, "request-second")
		req.Header.Set("X-Proof", "go-generated")
		req.Query.Set("go-step", req.Query.Get("go-step")+"-second")
		return req, nil
	})
	client.AddResponseInterceptor(func(_ context.Context, response httpclient.Response) (httpclient.Response, error) {
		calls = append(calls, "response")
		response.Body = append(response.Body, ":processed"...)
		return response, nil
	})
	refusal := errors.New("go-request-refused")
	client.AddErrorInterceptor(func(_ context.Context, err error) error {
		calls = append(calls, "failure")
		var failure *httpclient.Error
		if !errors.As(err, &failure) || failure.Status != http.StatusForbidden {
			t.Fatal("error interceptor did not receive the normalized failure")
		}
		return refusal
	})
	query := url.Values{"go-step": {"initial"}}
	response, err := client.Do(t.Context(), httpclient.Request{URL: "/value", Query: query})
	if err != nil || string(response.Body) != "go-parent:first-second:processed" ||
		!slices.Equal(calls, []string{"request-first", "request-second", "response"}) || query.Get("go-step") != "initial" {
		t.Fatal("Axios interceptor order, defensive copying or response transform was lost")
	}
	calls = nil
	remove()
	remove()
	response, err = client.Do(t.Context(), httpclient.Request{URL: "/error"})
	if !errors.Is(err, refusal) || response.Status != http.StatusForbidden || !slices.Equal(calls, []string{"request-second", "failure"}) {
		t.Fatal("removal or error interceptor changed subsequent request processing")
	}
	child, err := client.Create(axios.Config{NativeConfig: httpclient.NativeConfig{Header: http.Header{"X-Default": {"go-child"}}}})
	if err != nil {
		t.Fatal(err)
	}
	response, err = child.Do(t.Context(), httpclient.Request{URL: "/value"})
	if err != nil || string(response.Body) != "go-child:" || !slices.Equal(calls, []string{"request-second", "failure"}) {
		t.Fatal("a derived Axios client inherited interceptors or lost its overrides")
	}
}

type transportFunc func(context.Context, httpclient.Request) (httpclient.Response, error)

func (f transportFunc) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	return f(ctx, request)
}

func TestAxiosCustomTransportErrorAndConcurrentRegistration(t *testing.T) {
	const credential = "go-fixture-axios-secret"
	client, err := axios.New(axios.Config{TransportClient: transportFunc(func(_ context.Context, in httpclient.Request) (httpclient.Response, error) {
		if in.URL == "/go-error" {
			return httpclient.Response{Status: http.StatusBadGateway}, fmt.Errorf("wrapped %s", credential)
		}
		return httpclient.Response{Status: http.StatusNoContent}, nil
	})})
	if err != nil {
		t.Fatal(err)
	}
	client.AddErrorInterceptor(func(_ context.Context, err error) error {
		if strings.Contains(fmt.Sprintf("%#v %+v", err, err), credential) || errors.Unwrap(err) != nil {
			t.Fatal("the transport failure reached an interceptor with raw details")
		}
		return err
	})
	response, err := client.Do(t.Context(), httpclient.Request{URL: "/go-error"})
	if err == nil || strings.Contains(err.Error(), credential) || response.Status != http.StatusBadGateway {
		t.Fatal("the raw transport error escaped or its status was lost")
	}
	var requests sync.WaitGroup
	for range 32 {
		requests.Go(func() {
			remove := client.AddRequestInterceptor(func(_ context.Context, req httpclient.Request) (httpclient.Request, error) {
				req.Header.Add("X-Go-Request", "go-race")
				return req, nil
			})
			defer remove()
			if response, err := client.Do(t.Context(), httpclient.Request{URL: "/go-okay"}); err != nil || response.Status != http.StatusNoContent {
				t.Error("adding or removing another request's interceptor disrupted delivery")
			}
		})
	}
	requests.Wait()
}
