package dockercompose

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

	"github.com/molecule-dev/molecule/go/core/staging"
)

func TestOfflineEmbeddingsStagingContract(t *testing.T) {
	for _, fixture := range []struct {
		dependency string
		frontend   bool
	}{
		{"@molecule/api-ai-embeddings-local", false},
		{"@molecule/api-ai-embeddings-embeddinggemma", true},
	} {
		profile := offlineProviders[fixture.dependency]
		t.Run(profile.kind, func(t *testing.T) {
			project, modelRoot, artifact := stageOfflineFixture(t, fixture.dependency, fixture.frontend)
			env := staging.Environment{Slug: "go-stage-embeddings-" + profile.kind, Branch: "go-stage-embeddings"}
			config := staging.Config{ProjectPath: project, EnvOverrides: map[string]string{profile.setting: modelRoot}}
			var commands []string
			driver := New(func(_ context.Context, _ string, args []string, _ map[string]string) ([]byte, error) {
				commands = append(commands, args[5])
				return nil, nil
			}, nil)
			if urls, err := driver.Up(t.Context(), env, config); err != nil || urls.API == "" || (urls.App != "") != fixture.frontend {
				t.Fatalf("optional staging layout did not start: %v", err)
			}
			compose, err := os.ReadFile(filepath.Join(project, composePath(env.Slug)))
			var definition struct {
				Services map[string]struct {
					Environment map[string]string
					Health      healthcheck `yaml:"healthcheck"`
					Volumes     []yaml.Node
				}
			}
			if err != nil || yaml.Unmarshal(compose, &definition) != nil {
				t.Fatalf("optional staging Compose document was invalid: %v", err)
			}
			api := definition.Services["api"]
			var model bindMount
			if api.Environment[profile.setting] != offlineModelRoot || api.Environment["MOLECULE_EMBEDDINGS_NODE_DIR"] != offlineWorkerDir ||
				len(api.Health.Test) < 2 || api.Health.Test[1] != "node" || len(api.Volumes) != 2 || api.Volumes[0].Value != "api-data:/srv/data" ||
				api.Volumes[1].Decode(&model) != nil || model.Type != "bind" || !model.ReadOnly || model.Bind.CreateHostPath ||
				model.Source != escapeCompose(filepath.Join(modelRoot, filepath.FromSlash(profile.repository))) ||
				model.Target != offlineModelRoot+"/"+profile.repository {
				t.Fatal("model mount, health check, or persistence escaped the optional API layout")
			}
			image, err := os.ReadFile(filepath.Join(project, workDir, env.Slug, "Dockerfile.api"))
			if err != nil || !strings.Contains(string(image), offlineNodeImage) || !strings.Contains(string(image), "USER 100:101") ||
				!strings.Contains(string(image), "npm ci --omit=dev --ignore-scripts") || strings.Contains(string(image), modelRoot) {
				t.Fatal("optional worker image did not preserve pinned dependencies, its user, or the external model boundary")
			}
			if err := os.WriteFile(artifact, []byte("xo synthetic model fixture"), 0644); err != nil {
				t.Fatal(err)
			}
			if _, err := driver.Up(t.Context(), env, config); err != errOfflineLayout || !slices.Equal(commands, []string{"up"}) {
				t.Fatal("an invalid model was accepted or passed to Docker")
			}
			if err := os.Remove(artifact); err != nil {
				t.Fatal(err)
			}
			if err := driver.Down(t.Context(), env, config); err != nil || !slices.Equal(commands, []string{"up", "down"}) {
				t.Fatal("teardown required a model artifact that was already removed")
			}
		})
	}
}

func stageOfflineFixture(t *testing.T, dependency string, frontend bool) (project, modelRoot, artifact string) {
	t.Helper()
	project = prepareProject(t, frontend)
	api := project
	if frontend {
		api = filepath.Join(project, "api")
	}
	provider := offlineProviders[dependency]
	modelRoot = filepath.Join(t.TempDir(), "go-model-$fixture")
	artifact = filepath.Join(modelRoot, filepath.FromSlash(provider.repository), "onnx", "model.onnx")
	payload := []byte("go synthetic model fixture")
	worker := filepath.Join(api, "embeddings-worker")
	for _, directory := range []string{worker, filepath.Dir(artifact)} {
		if err := os.MkdirAll(directory, 0755); err != nil {
			t.Fatal(err)
		}
	}
	canonical, err := filepath.EvalSymlinks(modelRoot)
	if err != nil {
		t.Fatal(err)
	}
	modelRoot = canonical
	state, err := json.Marshal(map[string]any{"version": 1, "injected": []string{dependency}})
	if err != nil {
		t.Fatal(err)
	}
	modelLock := fmt.Sprintf(`{"schemaVersion":1,"models":{"%s":{"repository":"%s","files":{"onnx/model.onnx":{"size":%d,"sha256":"%x"}}}}}`,
		provider.kind, provider.repository, len(payload), sha256.Sum256(payload))
	for name, content := range map[string][]byte{
		artifact: payload, filepath.Join(api, "molecule.go.json"): state,
		filepath.Join(worker, "package.json"):      []byte(`{"name":"go-worker-fixture"}`),
		filepath.Join(worker, "package-lock.json"): []byte(`{"lockfileVersion":3}`), filepath.Join(worker, "models.lock.json"): []byte(modelLock),
	} {
		if err := os.WriteFile(name, content, 0644); err != nil {
			t.Fatal(err)
		}
	}
	return project, modelRoot, artifact
}

func TestLiveDockerComposeOfflineEmbeddingsConfig(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STAGING_DOCKER") != "1" {
		t.Skip("requires an opted-in local Docker Compose installation")
	}
	const dependency = "@molecule/api-ai-embeddings-embeddinggemma"
	profile := offlineProviders[dependency]
	project, modelRoot, _ := stageOfflineFixture(t, dependency, true)
	runner := func(ctx context.Context, directory string, args []string, variables map[string]string) ([]byte, error) {
		if len(args) > 5 && args[5] == "up" {
			args = append(slices.Clone(args[:5]), "config", "--format", "json")
		}
		data, err := runDocker(ctx, directory, args, variables)
		if err != nil {
			return nil, err
		}
		var resolved struct {
			Services map[string]struct {
				Volumes []struct {
					Source, Type, Target string
					ReadOnly             bool `json:"read_only"`
				}
			}
		}
		if json.Unmarshal(data, &resolved) != nil {
			t.Fatal("Docker Compose did not return a JSON configuration")
		}
		volumes := resolved.Services["api"].Volumes
		if len(volumes) != 2 || volumes[1].Type != "bind" || !volumes[1].ReadOnly || volumes[1].Source != escapeCompose(filepath.Join(modelRoot, filepath.FromSlash(profile.repository))) {
			t.Fatal("Docker Compose did not retain the literal read-only model mount")
		}
		return nil, nil
	}
	if _, err := New(runner, nil).Up(t.Context(), staging.Environment{Slug: "go-stage-embeddings-config", Branch: "go-embeddings-config"},
		staging.Config{ProjectPath: project, EnvOverrides: map[string]string{profile.setting: modelRoot}}); err != nil {
		t.Fatalf("Docker Compose rejected optional embeddings staging: %v", err)
	}
}
