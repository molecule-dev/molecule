package posthog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sdk "github.com/posthog/posthog-go"
)

func TestPostHogSDKClient(t *testing.T) {
	const key = "go-sdk-fixture-key"
	const distinctID = "go-sdk-test-actor"
	const event = "go-sdk-test-event"
	var redirectCalls, flags, captures atomic.Int32
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirect.Close()
	var reject atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if reject.Load() {
			http.Redirect(w, r, redirect.URL+r.URL.Path, http.StatusTemporaryRedirect)
			return
		}
		var body struct {
			Key        string `json:"api_key"`
			DistinctID string `json:"distinct_id"`
			Batch      []struct {
				Event      string `json:"event"`
				DistinctID string `json:"distinct_id"`
			} `json:"batch"`
		}
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&body) != nil || body.Key != key {
			t.Error("SDK fixture received the wrong method or project scope")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/flags/":
			if body.DistinctID != distinctID {
				t.Error("SDK flag request did not use the caller's distinct ID")
			}
			flags.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"featureFlags":{"go-test-flag":true}}`)
		case "/batch/":
			for _, message := range body.Batch {
				if message.Event == event && message.DistinctID == distinctID {
					captures.Add(1)
				}
			}
			w.WriteHeader(http.StatusOK)
		default:
			t.Error("SDK fixture received an unexpected route")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	t.Setenv("POSTHOG_API_KEY", key)
	t.Setenv("POSTHOG_HOST", server.URL)
	unbound, err := NewSDKClient("", redirect.URL)
	if err != nil || !errors.Is(unbound.Enqueue(sdk.Capture{DistinctId: distinctID, Event: event}), sdk.ErrSDKDisabled) {
		t.Fatal("an unrelated SDK endpoint inherited the ambient key")
	}
	_ = unbound.Close()
	if _, err := NewSDKClient(key, "http://example.invalid"); err == nil {
		t.Fatal("the SDK accepted an insecure non-loopback endpoint")
	}
	client, err := NewSDKClient("", "")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	data, err := json.Marshal(client)
	if err != nil || strings.Contains(string(data), key) || strings.Contains(fmt.Sprintf("%+v %#v", client, client), key) {
		t.Fatal("SDK diagnostics exposed the project key")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	payload := sdk.EvaluateFlagsPayload{DistinctId: distinctID, FlagKeys: []string{"go-test-flag"}}
	result, err := client.EvaluateFlags(payload)
	if err != nil || !result.IsEnabled("go-test-flag") || flags.Load() != 1 {
		t.Fatalf("the SDK did not return the flag evaluation: %v", err)
	}
	if err := client.Enqueue(sdk.Capture{DistinctId: distinctID, Event: event}); err != nil {
		t.Fatal(err)
	}
	if err := client.FlushWithContext(ctx); err != nil || captures.Load() != 1 {
		t.Fatalf("the SDK did not flush the event: %v", err)
	}
	reject.Store(true)
	if _, err := client.EvaluateFlags(payload); err == nil || redirectCalls.Load() != 0 {
		t.Fatal("the SDK followed or silently accepted a credentialed redirect")
	}
}
