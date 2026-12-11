package docker

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

func TestDockerModelPublishedRequestContract(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_DOCKER_MODEL_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript Docker model provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the pinned Docker model provider")
	}
	const reference = `
import {createProvider, DOCKER_CAPABILITIES, modelHostingDockerSecretDefinitions, toCreateBody} from '@molecule/api-model-hosting-docker'
const specs = JSON.parse(process.argv[1]);
const bodies = specs.map(spec => {
  const body = toCreateBody({name:spec.Name,image:spec.Image,port:spec.Port,healthPath:spec.HealthPath,
    env:spec.Env,secretEnv:spec.SecretEnv,command:spec.Command,cpu:spec.CPU,memoryMb:spec.MemoryMB,
    accelerator:spec.Accelerator},'127.0.0.1',2);
  body.Env.sort();
  return body;
});
const provider = createProvider({transport:()=>{ throw new Error('auth should not contact Docker'); }});
const auth = await provider.authHeaders('go-model-cpu');
console.log(JSON.stringify({bodies, auth, capabilities:DOCKER_CAPABILITIES, definitions:modelHostingDockerSecretDefinitions}));
`
	specs := []modelhosting.Spec{
		{Name: "go-model-cpu", Image: "go/model-cpu", Port: 8080, HealthPath: "/health",
			Accelerator: modelhosting.Accelerator{Kind: modelhosting.CPU}},
		{Name: "go-model-gpu", Image: "registry.example:5040/go/model-gpu:fixture", Port: 9000, HealthPath: "/go-ready",
			Command: []string{"go-model", "--serve"}, Env: map[string]string{"GO_PUBLIC": "go-fixture"},
			SecretEnv:   map[string]string{"GO_PRIVATE": "go-synthetic-fixture"},
			Accelerator: modelhosting.Accelerator{Kind: modelhosting.GPU}, CPU: 1.0000000009, MemoryMB: 256},
	}
	input, err := json.Marshal(specs)
	if err != nil {
		t.Fatal("could not encode Docker model fixtures")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference, string(input))
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published Docker model provider could not build its requests")
	}
	var expected any
	if err := json.Unmarshal(output, &expected); err != nil {
		t.Fatal("the published Docker model provider returned invalid JSON")
	}
	provider, err := New(Config{Scope: "go-model-reference", GPUs: 2})
	if err != nil {
		t.Fatal(err)
	}
	bodies := make([]map[string]any, 0, len(specs))
	for _, spec := range specs {
		body := provider.createBody(spec)
		labels := body["Labels"].(map[string]string)
		if labels[labelScope] != "go-model-reference" {
			t.Fatal("the Go provider omitted its deployment scope")
		}
		for _, label := range []string{labelScope, labelRegion, labelAccelerator} {
			delete(labels, label)
		}
		host := body["HostConfig"].(map[string]any)
		if !reflect.DeepEqual(host["CapDrop"], []string{"ALL"}) || !reflect.DeepEqual(host["SecurityOpt"], []string{"no-new-privileges"}) || host["PidsLimit"] != 256 {
			t.Fatal("the Go Docker request omitted its container security defaults")
		}
		for _, setting := range []string{"CapDrop", "SecurityOpt", "PidsLimit"} {
			delete(host, setting)
		}
		slices.Sort(body["Env"].([]string))
		bodies = append(bodies, body)
	}
	capabilities := provider.Capabilities()
	auth, err := provider.AuthHeaders(ctx, "go-model-cpu")
	if err != nil {
		t.Fatal("could not resolve the local Docker endpoint headers")
	}
	wire, err := json.Marshal(map[string]any{
		"bodies": bodies, "auth": auth, "definitions": SecretDefinitions(),
		"capabilities": map[string]any{"accelerators": capabilities.Accelerators, "regions": capabilities.Regions,
			"scaleToZero": capabilities.ScaleToZero, "idleTimeoutRange": capabilities.IdleTimeoutRange,
			"platformAuth": capabilities.PlatformAuth, "coldStartHint": capabilities.ColdStartHint},
	})
	var actual any
	if err != nil || json.Unmarshal(wire, &actual) != nil || !reflect.DeepEqual(actual, expected) {
		t.Fatal("the Go Docker requests, capabilities or setting definitions differed from the published contract")
	}
}
