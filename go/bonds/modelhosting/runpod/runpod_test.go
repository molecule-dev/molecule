package runpod

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

func TestRunPodServerlessLifecycle(t *testing.T) {
	key, fixture := rand.Text(), rand.Text()
	var mu sync.Mutex
	var active, templateExists, shared bool
	var creates, updates, probes, drains, templateDeletes int
	var scaling scalingPatch
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		write := func(value any) { json.NewEncoder(w).Encode(value) }
		endpoint := func() map[string]any {
			return map[string]any{"id": "go-endpoint", "name": "go-runpod", "templateId": "go-template", "workers": []any{},
				"workersMin": scaling.Minimum, "workersMax": scaling.Maximum, "idleTimeout": scaling.Idle,
				"scalerValue": scaling.Concurrency, "gpuTypeIds": []string{"AMPERE_24"}, "dataCenterIds": []string{"US"}}
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/templates":
			if templateExists {
				write([]template{{ID: "go-template", Name: "go-runpod-template"}})
			} else {
				write([]template{})
			}
		case "GET /v1/templates/go-template":
			write(template{ID: "go-template", Name: "go-runpod-template"})
		case "POST /v1/templates", "PATCH /v1/templates/go-template":
			var payload struct {
				Name       string            `json:"name"`
				Image      string            `json:"imageName"`
				Serverless bool              `json:"isServerless"`
				Disk       int               `json:"containerDiskInGb"`
				Env        map[string]string `json:"env"`
				Command    []string          `json:"dockerStartCmd"`
			}
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.Name != "go-runpod-template" ||
				payload.Image != "example.org/go-inference:fixture" || !payload.Serverless || payload.Disk != 25 ||
				payload.Env["MODEL_SECRET"] != fixture || payload.Env["PORT"] != "8080" ||
				payload.Env["HEALTH_CHECK_PATH"] != "/ping?go-fixture=ready" || len(payload.Command) != 2 {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			templateExists = true
			write(template{ID: "go-template", Name: "go-runpod-template"})
		case "GET /v1/endpoints":
			endpoints := []map[string]any{}
			if active {
				endpoints = append(endpoints, endpoint())
			}
			if shared {
				endpoints = append(endpoints, map[string]any{"id": "go-shared", "name": "go-shared", "templateId": "go-template"})
			}
			write(endpoints)
		case "POST /graphql":
			var payload struct{ Query string }
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || active ||
				!strings.Contains(payload.Query, `type: "LB"`) || !strings.Contains(payload.Query, `locations: "US"`) ||
				!strings.Contains(payload.Query, `gpuIds: "AMPERE_24,ADA_24"`) || !strings.Contains(payload.Query, `scalerValue: 3`) {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			creates++
			active = true
			write(map[string]any{"data": map[string]any{"saveEndpoint": endpoint()}})
		case "PATCH /v1/endpoints/go-endpoint":
			if !active || json.NewDecoder(r.Body).Decode(&scaling) != nil {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if scaling.Minimum == 0 && scaling.Maximum == 0 {
				drains++
			} else {
				updates++
			}
			write(endpoint())
		case "GET /v1/endpoints/go-endpoint":
			if !active || r.URL.Query().Get("includeWorkers") != "true" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			write(endpoint())
		case "DELETE /v1/endpoints/go-endpoint":
			if drains == 0 {
				w.WriteHeader(http.StatusConflict)
				return
			}
			active = false
			w.WriteHeader(http.StatusNoContent)
		case "DELETE /v1/templates/go-template":
			if active || shared {
				w.WriteHeader(http.StatusConflict)
				return
			}
			templateDeletes++
			templateExists = false
			w.WriteHeader(http.StatusNoContent)
		case "GET /go-endpoint/ping":
			probes++
			if r.URL.Query().Get("go-fixture") != "ready" || probes == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := New(Config{APIKey: key, RESTBaseURL: server.URL + "/v1", GraphQLURL: server.URL + "/graphql",
		EndpointTemplate: server.URL + "/{id}", PollInterval: time.Millisecond, ContainerDiskGB: 25})
	if err != nil {
		t.Fatal(err)
	}
	spec := modelhosting.Spec{Name: "go-runpod", Image: "example.org/go-inference:fixture", Port: 8080, HealthPath: "/ping?go-fixture=ready",
		Command: []string{"/serve", "fixture"}, SecretEnv: map[string]string{"MODEL_SECRET": fixture}, Access: modelhosting.Private,
		Region: "us", Accelerator: modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 20},
		Scaling: modelhosting.Scaling{MaxInstances: 4, IdleTimeoutSeconds: 25, Concurrency: 3}}
	options := modelhosting.DeployOptions{Timeout: time.Second}
	endpoint, err := provider.Deploy(t.Context(), spec, options)
	if err != nil || endpoint.Status != modelhosting.Ready || endpoint.ID != "go-endpoint" || endpoint.Region != "us" {
		t.Fatalf("could not provision the requested load balancer: %v", err)
	}
	if _, err := provider.Deploy(t.Context(), spec, options); err != nil {
		t.Fatalf("reapplying deployment failed: %v", err)
	}
	if data, err := provider.Get(t.Context(), endpoint.ID); err != nil || data == nil || data.Status != modelhosting.ScaledToZero ||
		data.Accelerator.Model != "AMPERE_24" || data.Scaling.MaxInstances != 4 {
		t.Fatalf("endpoint detail did not report observed worker state: %v", err)
	}
	if list, err := provider.List(t.Context()); len(list) != 1 || err != nil {
		t.Fatalf("endpoint list failed: %v", err)
	}
	if scaled, err := provider.Scale(t.Context(), endpoint.ID, modelhosting.Scaling{MinInstances: 1, MaxInstances: 2, IdleTimeoutSeconds: 9000}); err != nil || scaled.Scaling.MinInstances != 1 || scaled.Scaling.MaxInstances != 2 || scaled.Scaling.IdleTimeoutSeconds != 3600 {
		t.Fatalf("endpoint scaling failed: %v", err)
	}
	if err := provider.Remove(t.Context(), endpoint.ID); err != nil {
		t.Fatalf("scoped endpoint removal failed: %v", err)
	}
	if data, err := provider.Get(t.Context(), endpoint.ID); err != nil || data != nil {
		t.Fatalf("removed endpoint still exists: %v", err)
	}
	if err := provider.Remove(t.Context(), endpoint.ID); err != nil {
		t.Fatalf("removing an absent endpoint failed: %v", err)
	}
	mu.Lock()
	if creates != 1 || updates != 2 || probes != 3 || drains != 1 || templateDeletes != 1 {
		t.Errorf("unexpected endpoint lifecycle: creates %d, updates %d, probes %d, drains %d, template deletes %d", creates, updates, probes, drains, templateDeletes)
	}
	mu.Unlock()
	if _, err := provider.Deploy(t.Context(), spec, options); err != nil {
		t.Fatalf("recreating the deleted endpoint failed: %v", err)
	}
	mu.Lock()
	shared = true
	mu.Unlock()
	if err := provider.Remove(t.Context(), endpoint.ID); err != nil {
		t.Fatalf("removing an endpoint with a shared template failed: %v", err)
	}
	mu.Lock()
	if !templateExists || templateDeletes != 1 {
		t.Error("shared template was deleted")
	}
	mu.Unlock()
}

func TestRunPodRejectsInvalidTargetsAndRedactsVendorErrors(t *testing.T) {
	fixture := rand.Text()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		w.Write([]byte(fixture))
	}))
	defer server.Close()
	provider, err := New(Config{APIKey: fixture, RESTBaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.List(t.Context()); !errors.Is(err, modelhosting.ErrRemote) || strings.Contains(err.Error(), fixture) {
		t.Fatal("upstream diagnostic data escaped into the public error")
	}
	if _, err := provider.Get(t.Context(), "go-invalid/id"); !errors.Is(err, modelhosting.ErrSpec) {
		t.Fatalf("invalid endpoint ID returned %v", err)
	}
	if _, err := New(Config{APIKey: fixture, EndpointTemplate: "http://{id}.example.org"}); !errors.Is(err, modelhosting.ErrSpec) {
		t.Fatalf("insecure non-loopback endpoint returned %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := provider.AuthHeaders(ctx, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled request returned %v", err)
	}
}
