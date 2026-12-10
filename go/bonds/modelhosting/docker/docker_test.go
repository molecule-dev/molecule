package docker

import (
	"context"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestDockerModelRequestContract(t *testing.T) {
	provider, err := New(Config{Scope: "go-model-stub", SkipPull: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ image, repository, tag string }{
		{"registry.example:5040/go/model:v2", "registry.example:5040/go/model", "v2"},
		{"go-model", "go-model", "latest"},
		{"go-model@sha256:123", "go-model@sha256:123", ""},
	} {
		if name, tag := splitImage(test.image); name != test.repository || tag != test.tag {
			t.Fatal("OCI image repository and tag were not correctly separated")
		}
	}
	body := provider.createBody(modelhosting.Spec{Name: "go-model", Port: 8080, HealthPath: "/health", Image: "go/model",
		Accelerator: modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 16}, SecretEnv: map[string]string{"GO_SECRET": "go-fixture"},
		Env: map[string]string{"GO_FIXTURE": "safe"}, CPU: 1, MemoryMB: 128})
	host := body["HostConfig"].(map[string]any)
	bindings := host["PortBindings"].(map[string][]map[string]string)
	if bindings["8080/tcp"][0]["HostIp"] != "127.0.0.1" || len(host["DeviceRequests"].([]map[string]any)) != 1 ||
		body["Labels"].(map[string]string)[labelScope] != "go-model-stub" {
		t.Fatal("Docker model configuration omitted scoped loopback bindings or GPU selection")
	}
}

func TestLiveDockerModelEndpointLifecycle(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DOCKER_MODEL") != "1" {
		t.Skip("requires a local Docker Engine and the pinned Alpine fixture")
	}
	scope := "go-model-" + uuid.New()[:10]
	provider, err := New(Config{Scope: scope, SkipPull: true, PollInterval: 30 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	spec := modelhosting.Spec{Name: "go-fixture", Image: "alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f", Port: 8080, HealthPath: "/health", Region: "local",
		Accelerator: modelhosting.Accelerator{Kind: modelhosting.CPU}, Scaling: modelhosting.Scaling{MinInstances: 1, MaxInstances: 1},
		Access:  modelhosting.Public,
		Command: []string{"/bin/sh", "-c", localModelFixture},
		Env:     map[string]string{"GO_MODEL_FIXTURE": "go-version-one"},
	}
	check := func(step string, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", step, err)
		}
	}
	endpoint, err := provider.Deploy(ctx, spec, modelhosting.DeployOptions{Timeout: 15 * time.Second})
	check("start local model container", err)
	if endpoint.Status != modelhosting.Ready || endpoint.URL == "" || !strings.HasPrefix(endpoint.URL, "http://localhost:") {
		t.Fatalf("model did not reach loopback readiness: %s", endpoint.Status)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := provider.Remove(cleanup, endpoint.ID); err != nil {
			t.Errorf("delete isolated model: %v", err)
		}
	})
	fetch := func(target, expected string) {
		t.Helper()
		client := &http.Client{Timeout: 3 * time.Second}
		reply, err := client.Get(target + "/health")
		if err != nil {
			t.Fatal("model fixture was unreachable")
		}
		defer reply.Body.Close()
		data, err := io.ReadAll(reply.Body)
		if err != nil || reply.StatusCode != 200 || string(data) != expected {
			t.Fatal("endpoint did not serve the expected fixture")
		}
	}
	fetch(endpoint.URL, "go-version-one")
	unready := spec
	unready.HealthPath = "/go-not-ready"
	failed, err := provider.Deploy(ctx, unready, modelhosting.DeployOptions{Timeout: 2 * time.Second})
	if failed.Status == modelhosting.Ready || err == nil && failed.Status != modelhosting.Failed {
		t.Fatal("unready staging container was published")
	}
	first, err := provider.Get(ctx, endpoint.ID)
	check("locate original endpoint after failed rollout", err)
	if first == nil || first.Status != modelhosting.Ready || first.URL != endpoint.URL {
		t.Fatal("failed rollout removed the old endpoint")
	}
	fetch(first.URL, "go-version-one")
	spec.Env = map[string]string{"GO_MODEL_FIXTURE": "go-version-two"}
	updated, err := provider.Deploy(ctx, spec, modelhosting.DeployOptions{Timeout: 15 * time.Second})
	check("update model container", err)
	if updated.ID != endpoint.ID || updated.Status != modelhosting.Ready {
		t.Fatal("update changed endpoint identity or was not ready")
	}
	fetch(updated.URL, "go-version-two")
	list, err := provider.List(ctx)
	check("list scope-owned endpoints", err)
	if len(list) != 1 || list[0].ID != endpoint.ID {
		t.Fatal("list retained a retired or a staged container")
	}
	other, err := New(Config{Scope: scope + "-other", SkipPull: true})
	check("initialize unrelated model scope", err)
	if found, err := other.Get(ctx, endpoint.ID); err != nil || found != nil {
		t.Fatal("model endpoint was visible outside its scope")
	}
	check("idempotently remove unowned endpoint", other.Remove(ctx, endpoint.ID))
	stopped, err := provider.Scale(ctx, endpoint.ID, modelhosting.Scaling{MaxInstances: 1})
	check("stop endpoint", err)
	if stopped.Status != modelhosting.ScaledToZero {
		t.Fatal("Docker stop did not change the endpoint status")
	}
	started, err := provider.Scale(ctx, endpoint.ID, modelhosting.Scaling{MinInstances: 1, MaxInstances: 1})
	check("restart endpoint", err)
	if started.Status != modelhosting.Ready {
		t.Fatal("Docker start did not restore the endpoint")
	}
	check("remove endpoint", provider.Remove(ctx, endpoint.ID))
	if dead, err := provider.Get(ctx, endpoint.ID); err != nil || dead != nil {
		t.Fatal("deleted model remained listed")
	}
}

const localModelFixture = `cat > /tmp/go-model-health <<'MODEL'
#!/bin/sh
IFS= read -r request || exit 0
while IFS= read -r line; do
  [ "$line" = "$(printf '\r')" ] && break
done
case "$request" in
  "GET /health "*)
    length=$(printf '%s' "$GO_MODEL_FIXTURE" | wc -c)
    printf 'HTTP/1.1 200 OK\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s' "$length" "$GO_MODEL_FIXTURE"
    ;;
  *) printf 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';;
esac
MODEL
chmod 700 /tmp/go-model-health
exec nc -lk -p 8080 -e /tmp/go-model-health`
