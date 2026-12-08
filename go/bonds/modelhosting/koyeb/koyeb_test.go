package koyeb

import (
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

func TestKoyebDedicatedAppLifecycle(t *testing.T) {
	token := rand.Text()
	var state struct {
		sync.Mutex
		app, service, shared bool
		fields               definition
		rollouts, get, decks int
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		state.Lock()
		defer state.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		write := func(data any) { json.NewEncoder(w).Encode(data) }
		parent := map[string]any{"id": "go-app", "name": "go-model", "domains": []map[string]string{{"name": "go-model.example.org"}}}
		foreign := map[string]any{"id": "go-external", "name": "go-other", "domains": []any{}}
		item := func(status string) service {
			return service{ID: "go-service", Name: "go-model", App: "go-app", Deployment: "go-release", Status: status}
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/apps":
			if r.URL.Query().Get("name") != "go-model" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			apps := []any{foreign}
			if state.app {
				apps = append(apps, parent)
			}
			write(map[string]any{"apps": apps})
		case "GET /v1/apps/go-app":
			write(map[string]any{"app": parent})
		case "GET /v1/apps/go-external":
			write(map[string]any{"app": foreign})
		case "POST /v1/apps":
			var payload struct{ Name string }
			if json.NewDecoder(r.Body).Decode(&payload) != nil || state.app || payload.Name != "go-model" {
				w.WriteHeader(http.StatusConflict)
				return
			}
			state.app = true
			write(map[string]any{"app": parent})
		case "GET /v1/services":
			query := r.URL.Query()
			if serviceApp := query.Get("app_id"); serviceApp != "" {
				children := []service{}
				if state.service {
					children = append(children, item("HEALTHY"))
				}
				if state.shared {
					children = append(children, service{ID: "go-other", App: "go-app", Name: "go-other"})
				}
				write(serviceEnvelope{Services: children})
				return
			}
			state.decks++
			if query.Get("offset") == "0" {
				write(serviceEnvelope{Services: []service{{ID: "go-unowned", App: "go-external", Name: "go-unowned"}}, HasNext: true})
			} else {
				write(serviceEnvelope{Services: []service{item("HEALTHY")}})
			}
		case "POST /v1/services", "PUT /v1/services/go-service":
			var payload struct {
				App        string     `json:"app_id"`
				Definition definition `json:"definition"`
			}
			if json.NewDecoder(r.Body).Decode(&payload) != nil ||
				r.Method == http.MethodPost && (payload.App != "go-app" || state.service) ||
				string(payload.Definition["regions"]) != `["fra"]` || string(payload.Definition["instance_types"]) != `[{"type":"gpu-nvidia-l4"}]` ||
				!strings.Contains(string(payload.Definition["env"]), "{{ secret.go-key }}") {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			state.fields, state.service, state.get = payload.Definition, true, 0
			state.rollouts++
			write(serviceEnvelope{Service: pointer(item("STARTING"))})
		case "GET /v1/services/go-service":
			if !state.service {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			state.get++
			status := "HEALTHY"
			if state.get == 1 {
				status = "STARTING"
			}
			write(serviceEnvelope{Service: pointer(item(status))})
		case "GET /v1/deployments/go-release":
			state.fields["metadata"] = json.RawMessage(`{"go-fixture":"preserve"}`)
			write(map[string]any{"deployment": map[string]any{"definition": state.fields}})
		case "DELETE /v1/apps/go-app":
			if state.shared || !state.app {
				w.WriteHeader(http.StatusConflict)
				return
			}
			state.app, state.service = false, false
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	p, err := New(Config{APIToken: token, APIBaseURL: server.URL, PollInterval: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	spec := modelhosting.Spec{Name: "go-model", Image: "example.org/go-model:fixture", Port: 8080, HealthPath: "/health",
		Command: []string{"/app/model", "serve"}, SecretEnv: map[string]string{"MODEL_KEY": "{{ secret.go-key }}"},
		Access: modelhosting.Private, ServerEnforcesAuth: true, Region: "eu",
		Accelerator: modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 20},
		Scaling:     modelhosting.Scaling{MaxInstances: 3, IdleTimeoutSeconds: 420, Concurrency: 4}}
	options := modelhosting.DeployOptions{Timeout: time.Second}
	for range 2 {
		result, err := p.Deploy(t.Context(), spec, options)
		if err != nil || result.Status != modelhosting.Ready || result.URL != "https://go-model.example.org" || result.Region != "fra" {
			t.Fatalf("Koyeb deployment did not become ready: %v", err)
		}
	}
	if endpoint, err := p.Get(t.Context(), "go-service"); err != nil || endpoint == nil || endpoint.Scaling.Concurrency != 4 ||
		endpoint.Accelerator.Model != "gpu-nvidia-l4" {
		t.Fatalf("Koyeb reported incorrect endpoint details: %v", err)
	}
	if endpoints, err := p.List(t.Context()); err != nil || len(endpoints) != 1 || endpoints[0].ID != "go-service" {
		t.Fatalf("paginated service listing did not filter unrelated apps: %v", err)
	}
	if result, err := p.Scale(t.Context(), "go-service", modelhosting.Scaling{MinInstances: 1, MaxInstances: 2, IdleTimeoutSeconds: 600}); err != nil || result.Scaling.MinInstances != 1 || result.Scaling.MaxInstances != 2 {
		t.Fatalf("scaling did not roll out the requested limits: %v", err)
	}
	state.Lock()
	if state.rollouts != 3 || state.decks != 2 || len(state.fields["metadata"]) == 0 {
		t.Error("Koyeb changed the wrong deployment fields or missed a page")
	}
	state.shared = true
	state.Unlock()
	if err := p.Remove(t.Context(), "go-service"); !errors.Is(err, modelhosting.ErrUnsupported) {
		t.Fatalf("the shared app should have been protected: %v", err)
	}
	state.Lock()
	state.shared = false
	state.Unlock()
	if err := p.Remove(t.Context(), "go-service"); err != nil {
		t.Fatalf("could not remove the isolated app: %v", err)
	}
	if err := p.Remove(t.Context(), "go-service"); err != nil {
		t.Fatalf("removal was not idempotent: %v", err)
	}
	if headers, err := p.AuthHeaders(t.Context(), "go-service"); err != nil || len(headers) != 0 {
		t.Fatal("Koyeb platform credentials were forwarded to the deployed app")
	}
}

func TestKoyebRejectsUnsafeRequests(t *testing.T) {
	fixture := rand.Text()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		w.Write([]byte(fixture))
	}))
	defer server.Close()
	p, err := New(Config{APIToken: fixture, APIBaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	spec := modelhosting.Spec{Name: "go-model", Image: "example.org/go-model:fixture", Port: 8080, HealthPath: "/health",
		SecretEnv: map[string]string{"MODEL_KEY": fixture}, Access: modelhosting.Private, Region: "eu",
		Accelerator: modelhosting.Accelerator{Kind: modelhosting.CPU}, Scaling: modelhosting.Scaling{MaxInstances: 1, IdleTimeoutSeconds: 300}}
	if _, err := p.Deploy(t.Context(), spec, modelhosting.DeployOptions{}); !errors.Is(err, modelhosting.ErrSpec) {
		t.Fatalf("unprotected private deployment returned %v", err)
	}
	spec.ServerEnforcesAuth = true
	if _, err := p.Deploy(t.Context(), spec, modelhosting.DeployOptions{}); !errors.Is(err, modelhosting.ErrSpec) {
		t.Fatalf("plaintext secret returned %v", err)
	}
	if _, err := p.List(t.Context()); !errors.Is(err, modelhosting.ErrRemote) || strings.Contains(err.Error(), fixture) {
		t.Fatal("upstream responses leaked an opaque diagnostic")
	}
}

func pointer[T any](value T) *T { return &value }
