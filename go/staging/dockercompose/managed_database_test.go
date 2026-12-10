package dockercompose

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/molecule-dev/molecule/go/core/staging"
)

func TestManagedPGliteStagingArtifacts(t *testing.T) {
	project := prepareProject(t, true)
	api := filepath.Join(project, "api")
	worker := configurePGliteFixture(t, api)
	manifest := `{"dependencies":{"@electric-sql/pglite":"0.5.11","@electric-sql/pglite-socket":"0.2.14"}}`
	lock := `{"lockfileVersion":3,"packages":{"node_modules/@electric-sql/pglite":{"version":"0.5.11","resolved":"https://registry.npmjs.org/@electric-sql/pglite/-/pglite-0.5.11.tgz","integrity":"go-fixture"},"node_modules/@electric-sql/pglite-socket":{"version":"0.2.14","resolved":"https://registry.npmjs.org/@electric-sql/pglite-socket/-/pglite-socket-0.2.14.tgz","integrity":"go-fixture"}}}`
	writeFixture(t, filepath.Join(worker, "package.json"), manifest)
	writeFixture(t, filepath.Join(worker, "package-lock.json"), lock)
	var commands []string
	driver := New(func(_ context.Context, _ string, args []string, _ map[string]string) ([]byte, error) {
		commands = append(commands, args[5])
		return nil, nil
	}, nil)
	env := staging.Environment{Slug: "go-stage-pglite-fixture", Branch: "go-stage-pglite"}
	config := staging.Config{ProjectPath: project}
	if urls, err := driver.Up(t.Context(), env, config); err != nil || urls.API == "" || urls.App == "" {
		t.Fatal("could not stage the managed PGlite artifact fixture")
	}
	doc, err := os.ReadFile(filepath.Join(project, composePath(env.Slug)))
	var definition composeFile
	if err != nil || yaml.Unmarshal(doc, &definition) != nil {
		t.Fatal("managed PGlite staging did not emit Compose configuration")
	}
	service := definition.Services["api"]
	if service.Environment["PGLITE_DATA_DIR"] != pgliteDataDir || service.Environment["PGLITE_NODE_DIR"] != pgliteWorkerDir ||
		len(service.Health.Test) < 2 || service.Health.Test[1] != "node" || len(service.Volumes) != 1 || service.Volumes[0] != "api-data:/srv/data" {
		t.Fatal("staged PGlite did not retain the private engine or persistent volume")
	}
	image, err := os.ReadFile(filepath.Join(project, workDir, env.Slug, "Dockerfile.api"))
	if err != nil || !strings.Contains(string(image), pgliteBuildStage) || !strings.Contains(string(image), pgliteRuntimeCopy) ||
		!strings.Contains(string(image), managedAPICompile) || !strings.Contains(string(image), "USER 100:101") ||
		strings.Contains(string(image), project) {
		t.Fatal("staging did not generate a pinned non-root PGlite image")
	}
	combined := configurePGliteImage(&service, true)
	if strings.Count(combined, nodeAPIRuntimeStart) != 1 || !strings.Contains(combined, pgliteRuntimeCopy) || !strings.Contains(combined, offlineEmbeddingCopy) {
		t.Fatal("PGlite and offline models did not share one API runtime image")
	}
	writeFixture(t, filepath.Join(worker, "package-lock.json"), strings.Replace(lock, "0.2.14", "0.2.13", 1))
	if _, err := driver.Up(t.Context(), env, config); err == nil || !strings.Contains(err.Error(), "pinned generated Node runtime") || len(commands) != 1 {
		t.Fatal("staging passed an altered PGlite lock to Docker")
	}
}

func TestLiveDockerComposeManagedPGliteConfig(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STAGING_DOCKER") != "1" {
		t.Skip("requires an opted-in local Docker Compose installation")
	}
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires pinned PGlite worker fixtures")
	}
	project := prepareProject(t, true)
	writePGlitePackageFiles(t, configurePGliteFixture(t, filepath.Join(project, "api")), modules)
	runner := func(ctx context.Context, directory string, args []string, variables map[string]string) ([]byte, error) {
		if len(args) > 5 && args[5] == "up" {
			args = append(slices.Clone(args[:5]), "config", "--format", "json")
		}
		output, err := runDocker(ctx, directory, args, variables)
		if err != nil {
			return nil, err
		}
		var config struct {
			Services map[string]struct {
				Environment map[string]string
				Volumes     []struct{ Type, Source, Target string }
			}
		}
		if err := yaml.Unmarshal(output, &config); err != nil {
			t.Fatal("Docker Compose did not return a resolved PGlite configuration")
		}
		api := config.Services["api"]
		if api.Environment["PGLITE_DATA_DIR"] != pgliteDataDir || api.Environment["PGLITE_NODE_DIR"] != pgliteWorkerDir ||
			len(api.Volumes) != 1 || api.Volumes[0].Type != "volume" || api.Volumes[0].Source != "api-data" || api.Volumes[0].Target != "/srv/data" {
			t.Fatal("Docker Compose did not retain the managed PGlite runtime and data volume")
		}
		return nil, nil
	}
	if _, err := New(runner, nil).Up(t.Context(), staging.Environment{Slug: "go-stage-pglite-config", Branch: "go-stage-pglite"},
		staging.Config{ProjectPath: project}); err != nil {
		t.Fatalf("Docker Compose rejected the PGlite configuration: %v", err)
	}
}

func TestLiveDockerComposeManagedPGlite(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STAGING_UP") != "1" {
		t.Skip("requires an opted-in Docker build and the PGlite engine fixture")
	}
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires pinned PGlite worker fixtures")
	}
	project := prepareProject(t, false)
	writePGlitePackageFiles(t, configurePGliteFixture(t, project), modules)
	writeFixture(t, filepath.Join(project, "go.mod"), `module example.test/go-compose-pglite

go 1.26.11

require github.com/molecule-dev/molecule/go v0.0.0-20261210065458-3d7530707f30
`)
	writeFixture(t, filepath.Join(project, "main.go"), `package main

import (
	"context"
	"io"
	"net/http"
	"os"

	"github.com/molecule-dev/molecule/go/bonds/database/pglite"
)

func main() {
	ctx := context.Background()
	pool, err := pglite.OpenEmbedded(ctx, pglite.EmbeddedConfig{})
	if err != nil { os.Exit(1) }
	defer pool.Close()
	if _, err := pool.Exec(ctx,"CREATE TABLE IF NOT EXISTS go_stage_receipts (id TEXT PRIMARY KEY)"); err != nil { os.Exit(1) }
	http.HandleFunc("GET /health/ready",func(w http.ResponseWriter,r *http.Request) {
		if err := pool.Ping(r.Context()); err != nil { http.Error(w,"unavailable",503); return }
		w.WriteHeader(200)
	})
	http.HandleFunc("POST /api/receipt",func(w http.ResponseWriter,r *http.Request) {
		if _,err:=pool.Exec(r.Context(),"INSERT INTO go_stage_receipts VALUES ('go-pglite-persisted')"); err != nil { http.Error(w,"insert failed",500); return }
		w.WriteHeader(201)
	})
	http.HandleFunc("GET /api/receipt",func(w http.ResponseWriter,r *http.Request) {
		rows,err:=pool.Query(r.Context(),"SELECT id FROM go_stage_receipts")
		if err!=nil || len(rows.Values)!=1 { http.Error(w,"missing",404); return }
		_,_=io.WriteString(w,rows.Values[0][0].(string))
	})
	if err := http.ListenAndServe(":4000",nil); err != nil { os.Exit(1) }
}
`)
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Minute)
	defer cancel()
	tidy := exec.CommandContext(ctx, "go", "mod", "tidy")
	tidy.Dir = project
	if err := tidy.Run(); err != nil {
		t.Fatal("could not resolve the signed PGlite Go runtime")
	}
	driver := New(nil, nil)
	env := staging.Environment{Slug: fmt.Sprintf("go-compose-pglite-%d", time.Now().UnixNano()), Branch: "go-compose-pglite"}
	config := staging.Config{ProjectPath: project}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := driver.Down(cleanup, env, config); err != nil {
			t.Error("could not remove the isolated PGlite staging project")
		}
	})
	urls, err := driver.Up(ctx, env, config)
	if err != nil {
		t.Fatalf("managed PGlite Compose build did not become ready: %v", err)
	}
	request, _ := http.NewRequestWithContext(ctx, http.MethodPost, urls.API+"/api/receipt", nil)
	client := http.Client{Timeout: 5 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal("could not reach the staged managed database")
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusCreated {
		t.Fatal("the staged Go API could not write its PGlite receipt")
	}
	if _, err := driver.command(ctx, project, env.Slug, 30*time.Second, nil, "restart", "api"); err != nil {
		t.Fatal("could not restart the isolated staging API")
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		request, _ := http.NewRequestWithContext(ctx, http.MethodGet, urls.API+"/api/receipt", nil)
		response, err := client.Do(request)
		if err == nil {
			body, err := io.ReadAll(io.LimitReader(response.Body, 1024))
			_ = response.Body.Close()
			if err == nil && response.StatusCode == 200 && string(body) == "go-pglite-persisted" {
				return
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("the staged PGlite database did not retain its receipt after the container restarted")
}

func configurePGliteFixture(t *testing.T, api string) string {
	t.Helper()
	worker := filepath.Join(api, "pglite-runtime")
	if err := os.Mkdir(worker, 0755); err != nil {
		t.Fatal(err)
	}
	writeFixture(t, filepath.Join(api, "molecule.go.json"), `{"version":1,"injected":["@molecule/api-database-pglite"]}`)
	return worker
}

func writePGlitePackageFiles(t *testing.T, worker, modules string) {
	t.Helper()
	for _, file := range []string{"package.json", "package-lock.json"} {
		contents, err := os.ReadFile(filepath.Join(modules, file))
		if err != nil {
			t.Fatal("could not read the pinned PGlite fixtures")
		}
		writeFixture(t, filepath.Join(worker, file), string(contents))
	}
}

func writeFixture(t *testing.T, path, contents string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
}
