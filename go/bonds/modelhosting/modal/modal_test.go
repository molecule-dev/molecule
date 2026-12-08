package modal

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

type httpFixture func(context.Context, httpclient.Request) (httpclient.Response, error)

func (fixture httpFixture) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	return fixture(ctx, request)
}

func sampleSpec() modelhosting.Spec {
	return modelhosting.Spec{Name: "go-modal-model", Image: "registry.invalid/go-image:fixed", Command: []string{"model", "--name", `go-model "fixture"`}, Port: 8080, HealthPath: "/health",
		Env: map[string]string{"MODEL": "go-model"}, SecretEnv: map[string]string{"MODEL_TOKEN": "modal:go-secret"}, Accelerator: modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 24},
		Region: "us", Scaling: modelhosting.Scaling{MaxInstances: 3, IdleTimeoutSeconds: 90, Concurrency: 2}, Access: modelhosting.Private}
}

func TestModalAppSourceUsesSecretReferences(t *testing.T) {
	spec := sampleSpec()
	source, err := appSource(spec, Config{AddPython: "3.12", StartupTimeoutSeconds: 600})
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{`gpu="L4"`, `add_python="3.12"`, `modal.Secret.from_name("go-secret", required_keys=["MODEL_TOKEN"])`,
		`requires_proxy_auth=True`, `@modal.concurrent(max_inputs=2)`, `subprocess.Popen(["model","--name","go-model \"fixture\""])`} {
		if !strings.Contains(source, token) {
			t.Errorf("generated Python lacks %s", token)
		}
	}
	if python, err := exec.LookPath("python3"); err == nil {
		command := exec.CommandContext(t.Context(), python, "-c", "import ast, sys; ast.parse(sys.stdin.read())")
		command.Stdin = strings.NewReader(source)
		if err := command.Run(); err != nil {
			t.Fatalf("generated Python syntax: %v", err)
		}
	}
	spec.SecretEnv["MODEL_TOKEN"] = "go-inline-fixture"
	if _, err := appSource(spec, Config{}); !errors.Is(err, modelhosting.ErrSpec) {
		t.Fatalf("inline secret accepted: %v", err)
	}
	spec.Accelerator.Model = "T4"
	if _, err := appSource(spec, Config{}); !errors.Is(err, modelhosting.ErrUnsupported) {
		t.Fatalf("requested GPU cannot meet minimum memory: %v", err)
	}
}

func TestModalCLIAndEndpointHealthProtocol(t *testing.T) {
	const name = "go-modal-model"
	const expectedURL = "https://go-workspace-go-env--go-modal-model.modal.run"
	var mutex sync.Mutex
	var healthy, deployed, public bool
	var deployCount, scaleCount, stopCount int
	var lastDir string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mutex.Lock()
		defer mutex.Unlock()
		if r.URL.Path != "/health" || !public && (r.Header.Get("Modal-Key") != "go-proxy-id" || r.Header.Get("Modal-Secret") != "go-proxy-fixture") ||
			public && (r.Header.Get("Modal-Key") != "" || r.Header.Get("Modal-Secret") != "") {
			t.Error("incorrect health check route or proxy credentials")
		}
		if !healthy {
			healthy = true
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	client := httpFixture(func(ctx context.Context, call httpclient.Request) (httpclient.Response, error) {
		if call.URL != expectedURL+"/health" {
			t.Fatal("health probe escaped Modal workspace endpoint")
		}
		request, err := http.NewRequestWithContext(ctx, call.Method, server.URL+"/health", nil)
		if err != nil {
			return httpclient.Response{}, err
		}
		request.Header = call.Header
		response, err := server.Client().Do(request)
		if err != nil {
			return httpclient.Response{}, err
		}
		defer response.Body.Close()
		data, err := io.ReadAll(response.Body)
		return httpclient.Response{Status: response.StatusCode, Header: response.Header, Body: data}, err
	})
	runner := func(_ context.Context, command Command) ([]byte, error) {
		mutex.Lock()
		defer mutex.Unlock()
		if !slices.Contains(command.Environment, "MODAL_TOKEN_ID=go-modal-auth") ||
			!slices.Contains(command.Environment, "MODAL_TOKEN_SECRET=go-modal-fixture") ||
			!slices.Contains(command.Environment, "MODAL_ENVIRONMENT=go-env") || strings.Contains(strings.Join(command.Environment, " "), "go-proxy") {
			t.Error("Modal command did not receive the scoped environment")
		}
		switch strings.Join(command.Arguments, " ") {
		case "deploy app.py":
			data, err := os.ReadFile(filepath.Join(command.Directory, "app.py"))
			if err != nil || !strings.Contains(string(data), `app = modal.App("go-modal-model")`) || strings.Contains(string(data), "go-proxy-fixture") {
				t.Error("deployment source missing, unexpected or contains inline credentials")
			}
			deployCount++
			lastDir, deployed, public = command.Directory, true, strings.Contains(string(data), "requires_proxy_auth=False")
		case "app list --json":
			state := "stopped"
			if deployed {
				state = "deployed"
			}
			return json.Marshal([]appRow{{ID: "go-app", Name: name, State: state, CreatedAt: "2026-12-08T00:00:00Z"}, {Name: "go-stopped", State: "stopped"}})
		case "app stop " + name:
			stopCount++
			deployed = false
		default:
			if command.Binary != "go-python" || len(command.Arguments) != 2 || command.Arguments[0] != "-c" ||
				!strings.Contains(command.Arguments[1], "max_containers=5, scaledown_window=80") {
				t.Error("unexpected Modal autoscaler invocation")
			}
			scaleCount++
		}
		return nil, nil
	}
	provider, err := New(Config{TokenID: "go-modal-auth", TokenSecret: "go-modal-fixture", Workspace: "go-workspace", Environment: "go-env", EnvironmentSuffix: "go-env",
		ProxyTokenID: "go-proxy-id", ProxyTokenSecret: "go-proxy-fixture", PythonBin: "go-python", PollInterval: time.Millisecond,
		Runner: runner, HealthClient: client})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	spec := sampleSpec()
	result, err := provider.Deploy(ctx, spec, modelhosting.DeployOptions{Timeout: time.Second})
	if err != nil || result.Status != modelhosting.Ready || result.URL != expectedURL || result.Accelerator.Kind != modelhosting.GPU {
		t.Fatalf("managed deploy failed with status %q: %v", result.Status, err)
	}
	if _, err := os.Stat(lastDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("generated deployment scratch is still on disk")
	}
	if headers, err := provider.AuthHeaders(ctx, name); err != nil || headers.Get("Modal-Key") != "go-proxy-id" {
		t.Fatalf("private endpoint auth failed: %v", err)
	}
	if result, err := provider.List(ctx); err != nil || len(result) != 1 || result[0].ID != name || result[0].CreatedAt == "" {
		t.Fatalf("deployed endpoint list: %v", err)
	}
	if resized, err := provider.Scale(ctx, name, modelhosting.Scaling{MinInstances: 1, MaxInstances: 5, IdleTimeoutSeconds: 80}); err != nil || resized.Scaling.Concurrency != 2 || resized.Scaling.MaxInstances != 5 {
		t.Fatalf("autoscaler response: %v", err)
	}
	spec.Access = modelhosting.Public
	if _, err := provider.Deploy(ctx, spec, modelhosting.DeployOptions{Timeout: time.Second}); err != nil {
		t.Fatal(err)
	}
	if headers, err := provider.AuthHeaders(ctx, name); err != nil || len(headers) != 0 {
		t.Fatalf("public endpoint auth: %v", err)
	}
	for range 2 {
		if err := provider.Remove(ctx, name); err != nil {
			t.Fatal(err)
		}
	}
	if endpoint, err := provider.Get(ctx, name); err != nil || endpoint != nil {
		t.Fatalf("stopped endpoint still serving: %v", err)
	}
	mutex.Lock()
	defer mutex.Unlock()
	if deployCount != 2 || scaleCount != 1 || stopCount != 1 {
		t.Fatalf("unexpected CLI operation counts %d/%d/%d", deployCount, scaleCount, stopCount)
	}
}

func TestModalDatedPricing(t *testing.T) {
	provider := &Provider{}
	spec := sampleSpec()
	cost, err := provider.Estimate(t.Context(), spec, modelhosting.ExpectedLoad{RequestsPerDay: 10000, BusyMSPerRequest: 1000})
	if err != nil || cost.Currency != "USD" || cost.Monthly != 76.59 || len(cost.Basis) != 3 || cost.Basis[0].VerifiedAt != priceDate {
		t.Fatalf("dated L4 cost: %.2f %v", cost.Monthly, err)
	}
	spec.Accelerator = modelhosting.Accelerator{Kind: modelhosting.GPU, Model: "H100", MinVRAMGB: 80}
	if _, err := provider.Estimate(t.Context(), spec, modelhosting.ExpectedLoad{}); !errors.Is(err, modelhosting.ErrUnsupported) {
		t.Fatalf("unverified GPU pricing: %v", err)
	}
}
