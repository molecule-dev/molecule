package dockercompose

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/molecule-dev/molecule/go/core/staging"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/utilities/stagingstate"
)

func prepareProject(t *testing.T, frontend bool) string {
	t.Helper()
	root := t.TempDir()
	files := []string{"go.mod", "go.sum"}
	if frontend {
		files = []string{"api/go.mod", "api/go.sum", "package.json", "package-lock.json", "app/package.json"}
	}
	for _, name := range files {
		file := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestStagingComposeArtifacts(t *testing.T) {
	env := staging.Environment{Slug: "go-stage-test", Branch: "go-branch\nservices: ${GO_STAGE_BRANCH}", CreatedAt: "2026-12-07T21:00:00.000Z"}
	ports := stagingstate.Ports{API: 38000, App: 38001, DB: 38002}
	layout := Layout{APIContext: "api", Frontend: true, FrontendBuildKeys: []string{"VITE_PUBLIC_LABEL"}}
	artifacts, err := Generate(env, ports, layout, []string{"JWT_SECRET", "PROVIDER_API_KEY"})
	if err != nil {
		t.Fatal(err)
	}
	var result composeFile
	if err := yaml.Unmarshal(artifacts.Compose, &result); err != nil || !slices.Equal(result.Services["api"].Ports, []string{"127.0.0.1:38000:4000"}) ||
		result.Services["api"].Build.Dockerfile != "../.molecule/staging/go-stage-test/Dockerfile.api" ||
		result.Services["api"].Environment["JWT_SECRET"] != "${JWT_SECRET}" || result.Services["db"].EnvFile[0].Path == result.Services["api"].EnvFile[3].Path ||
		result.Services["app"].Build.AdditionalContexts["staging"] != "./go-stage-test/web" || result.Services["db"].Environment["POSTGRES_DB"] != "go-stage-go-stage-test" ||
		len(result.Services["app"].Build.Args) != 1 || result.Services["app"].Build.Args["VITE_PUBLIC_LABEL"] != "${VITE_PUBLIC_LABEL}" {
		t.Fatal("native staging setup failed to isolate port bindings, credentials, or the Go and React build contexts")
	}
	if !strings.Contains(artifacts.Files["Dockerfile.api"], "CGO_ENABLED=0 go build") || !strings.Contains(artifacts.Files["Dockerfile.api.dockerignore"], "**/.env*") ||
		!strings.Contains(artifacts.Files["Dockerfile.api.dockerignore"], "**/.keys") ||
		!strings.Contains(artifacts.Files["Dockerfile.app"], "ENV VITE_PUBLIC_LABEL=${VITE_PUBLIC_LABEL}") ||
		strings.Contains(artifacts.Files["Dockerfile.app"], "JWT_SECRET") ||
		!strings.Contains(artifacts.Files["web/nginx.conf"], "proxy_pass http://api:4000") || strings.Contains(string(artifacts.Compose), "\nservices: ${GO_STAGE_BRANCH}") {
		t.Fatal("Go artifacts did not compile and route the runtime without embedding local env files")
	}
	if result.Services["api"].Environment["STAGING_BRANCH"] != "go-branch services: $${GO_STAGE_BRANCH}" {
		t.Fatal("branch metadata was interpreted as a Compose variable")
	}
	api := result.Services["api"]
	if api.Environment["DATABASE_PATH"] != "/srv/data/go-app.sqlite" || api.Environment["SQLITE_PATH"] != api.Environment["DATABASE_PATH"] ||
		!slices.Contains(api.Volumes, any("api-data:/srv/data")) {
		t.Fatal("staged SQLite did not use the persistent volume for native Go projects")
	}
	if _, err := Generate(staging.Environment{Slug: "../go-invalid"}, ports, Layout{APIContext: "."}, nil); err == nil {
		t.Fatal("a branch could leave the environment's staging directory")
	}
	layout.FrontendBuildKeys = []string{"JWT_SECRET"}
	if _, err := Generate(env, ports, layout, nil); err == nil {
		t.Fatal("a runtime-only variable could enter the frontend build")
	}
}

func TestStagingComposePortablePortAndLogHelpers(t *testing.T) {
	for _, fixture := range []struct {
		slug        string
		width, port int
	}{{"go-café-🎯", 100, 4099}, {"go-стенд", 97, 4093}, {"go-basic", 100, 4076}} {
		if got := FallbackPort(4000, fixture.slug, fixture.width); got != fixture.port {
			t.Fatalf("fallback port for %q = %d, want %d", fixture.slug, got, fixture.port)
		}
	}
	if lines := stringLines("  go-output\n\n \n go-ready \n"); !slices.Equal(lines, []string{"  go-output", " ", " go-ready "}) {
		t.Fatal("Docker log snapshots lost meaningful whitespace")
	}
}

func TestStagingComposeRejectsIncompleteFrontend(t *testing.T) {
	project := prepareProject(t, true)
	if err := os.Remove(filepath.Join(project, "package-lock.json")); err != nil {
		t.Fatal(err)
	}
	driver := New(func(context.Context, string, []string, map[string]string) ([]byte, error) {
		t.Error("incomplete frontend reached Docker")
		return nil, nil
	}, nil)
	environment := staging.Environment{Slug: "go-incomplete-frontend", Branch: "go-incomplete-frontend"}
	_, err := driver.Up(t.Context(), environment, staging.Config{ProjectPath: project})
	if err == nil || !strings.Contains(err.Error(), "package-lock.json") {
		t.Fatal("staging did not report the missing frontend lockfile")
	}
}

func TestStagingComposeLifecycleContract(t *testing.T) {
	project := prepareProject(t, true)
	var calls [][]string
	failDown := false
	runner := func(_ context.Context, directory string, args []string, _ map[string]string) ([]byte, error) {
		calls = append(calls, slices.Clone(args))
		if len(args) <= 2 {
			return []byte("Docker Compose version v2.24.5"), nil
		}
		if directory != project || !strings.HasPrefix(args[4], "molecule-staging-go-") {
			return nil, errors.New("unexpected staging target")
		}
		switch args[5] {
		case "up":
			if !slices.Contains(args, "--wait") {
				t.Error("provider did not wait for healthy staging startup")
			}
		case "ps":
			return []byte("{\"Service\":\"api\",\"State\":\"running\",\"Health\":\"healthy\"}\ninvalid\n{\"Service\":\"app\",\"State\":\"running\",\"Health\":\"starting\"}"), nil
		case "logs":
			return []byte("go-output\n\ngo-ready\n"), nil
		case "down":
			if failDown {
				return nil, errors.New("go-daemon failure")
			}
		}
		return nil, nil
	}
	driver := New(runner, func() time.Time { return time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC) })
	registry := new(bond.Registry)
	if err := bond.Register[staging.Driver](registry, staging.Category, driver); err != nil {
		t.Fatal("staging Compose provider did not bond")
	}
	bound, ok := bond.Get[staging.Driver](registry, staging.Category)
	if !ok || bound.Name() != "docker-compose" {
		t.Fatal("staging provider contract could not be resolved")
	}
	ctx := t.Context()
	if prereqs, err := bound.CheckPrerequisites(ctx); err != nil || !prereqs.Met || len(prereqs.Missing) != 0 {
		t.Fatal("supported Compose prerequisite was rejected")
	}
	config := staging.Config{ProjectPath: project, PortRange: &staging.PortRange{Start: 38000, End: 38008}}
	main := staging.Environment{Slug: "go-main", Branch: "feature/go-main"}
	other := staging.Environment{Slug: "go-other", Branch: "feature/go-other"}
	first, err := bound.Up(ctx, main, config)
	if err != nil || first.API != "http://localhost:38000" || first.App != "http://localhost:38001" {
		t.Fatal("first staged app lost its Go API or React ports")
	}
	if second, err := bound.Up(ctx, other, config); err != nil || second.API != "http://localhost:38003" {
		t.Fatal("second staged app reused an earlier port")
	}
	secretPath := filepath.Join(project, workDir, main.Slug, ".env.private")
	firstSecret, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatal("initial private staging env was not written")
	}
	if again, err := bound.Up(ctx, main, config); err != nil || again != first {
		t.Fatal("redeploy changed the existing staged app's endpoints")
	}
	secondSecret, err := os.ReadFile(secretPath)
	if err != nil || string(secondSecret) != string(firstSecret) {
		t.Fatal("redeploy replaced credentials already in use by running containers")
	}
	if health, err := bound.Health(ctx, main, config); err != nil || health.Healthy || health.API.Status != "healthy" || health.App.Status != "starting" {
		t.Fatal("Compose health treated a starting container as ready")
	}
	if logs, err := bound.Logs(ctx, main, config, staging.LogOptions{Service: staging.API, Tail: 12}); err != nil || logs.Service != staging.API || !slices.Equal(logs.Lines, []string{"go-output", "go-ready"}) {
		t.Fatal("Compose log snapshot lost its service or nonempty lines")
	}
	if _, err := bound.Logs(ctx, main, config, staging.LogOptions{Follow: true}); err == nil {
		t.Fatal("unsupported streaming log follow returned a silent snapshot")
	}
	failDown = true
	if err := bound.Down(ctx, main, config); err == nil {
		t.Fatal("teardown concealed a daemon error")
	}
	if _, err := os.Stat(filepath.Join(project, composePath(main.Slug))); err != nil {
		t.Fatal("failed teardown lost retry metadata")
	}
	failDown = false
	if err := bound.Down(ctx, main, config); err != nil {
		t.Fatal("could not clean the intended staging project")
	}
	if remaining, err := bound.List(ctx, config); err != nil || len(remaining) != 1 || remaining[0].Slug != other.Slug || remaining[0].APIURL == "" {
		t.Fatal("teardown removed unrelated deployment state or artifacts")
	}
	number := len(calls)
	if _, err := bound.Up(ctx, staging.Environment{Slug: "../go-escape"}, config); err == nil || len(calls) != number {
		t.Fatal("invalid staging input reached Docker")
	}
	if _, err := os.Stat(secretPath); !os.IsNotExist(err) {
		t.Fatal("successful teardown retained a private credential file")
	}
}

func TestLiveDockerComposeConfig(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STAGING_DOCKER") != "1" {
		t.Skip("requires an opted-in local Docker Compose installation")
	}
	project := prepareProject(t, true)
	runner := func(ctx context.Context, directory string, args []string, variables map[string]string) ([]byte, error) {
		if len(args) > 5 && args[5] == "up" {
			args = append(slices.Clone(args[:5]), "config", "--quiet")
		}
		return runDocker(ctx, directory, args, variables)
	}
	var registry, independent bond.Registry
	if staging.HasProvider(&registry) {
		t.Fatal("empty staging registry already contained a driver")
	}
	if err := staging.SetProvider(&registry, New(runner, nil)); err != nil || staging.HasProvider(&independent) {
		t.Fatal("staging driver was not isolated to the application")
	}
	driver, found := staging.GetProvider(&registry)
	if !found {
		t.Fatal("Go Compose driver was not available through the staging registry")
	}
	if prerequisites, err := driver.CheckPrerequisites(t.Context()); err != nil || !prerequisites.Met {
		t.Fatal("local Docker Compose prerequisites did not pass")
	}
	if _, err := driver.Up(t.Context(), staging.Environment{Slug: "go-compose-config", Branch: "go-config"}, staging.Config{ProjectPath: project}); err != nil {
		t.Fatalf("Docker Compose rejected generated Go staging configuration: %v", err)
	}
}
