package dockercompose

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/staging"
)

func TestLiveDockerComposeUpAndDown(t *testing.T) {
	liveComposeLifecycle(t, true)
}

func TestLiveDockerComposeAPIOnlyUpAndDown(t *testing.T) {
	liveComposeLifecycle(t, false)
}

func liveComposeLifecycle(t *testing.T, frontend bool) {
	t.Helper()
	if os.Getenv("MOLECULE_TEST_STAGING_UP") != "1" {
		t.Skip("requires an opted-in Docker build and the staging images")
	}
	project := prepareProject(t, frontend)
	if !frontend {
		// A standalone module using only the standard library has no go.sum.
		if err := os.Remove(filepath.Join(project, "go.sum")); err != nil {
			t.Fatal(err)
		}
	}
	for name, contents := range map[string]string{
		"api/go.mod":        "module example.test/go-staging\n\ngo 1.26.0\n",
		"package.json":      `{"name":"go-staging","version":"1.0.0","private":true,"workspaces":["app"]}`,
		"package-lock.json": `{"name":"go-staging","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"go-staging","version":"1.0.0","workspaces":["app"]},"app":{"name":"go-staging-app","version":"1.0.0"},"node_modules/go-staging-app":{"resolved":"app","link":true}}}`,
		"app/package.json":  `{"name":"go-staging-app","version":"1.0.0","private":true,"scripts":{"build":"node build.mjs"}}`,
		"app/build.mjs":     `import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('dist', {recursive: true}); writeFileSync('dist/index.html', '<!doctype html><title>Go staging</title><main>go-staging-frontend</main>');`,
		"api/main.go": `package main

import (
	"fmt"
	"net/http"
	"os"
)

func main() {
	fmt.Println("go-staging-api-started")
	http.HandleFunc("/health/ready", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	http.HandleFunc("/api/go-staging", func(w http.ResponseWriter, _ *http.Request) {
		if os.Getenv("DATABASE_URL") == "" || os.Getenv("JWT_SECRET") == "" {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("go-staging-api"))
	})
	if err := http.ListenAndServe(":4000", nil); err != nil {
		os.Exit(1)
	}
}
`,
	} {
		if !frontend {
			var apiFile bool
			name, apiFile = strings.CutPrefix(name, "api/")
			if !apiFile {
				continue
			}
		}
		if err := os.WriteFile(filepath.Join(project, name), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	driver := New(nil, nil)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	env := staging.Environment{Slug: fmt.Sprintf("go-compose-live-%d", time.Now().UnixNano()), Branch: "go-compose-live"}
	config := staging.Config{ProjectPath: project}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := driver.Down(cleanup, env, config); err != nil {
			t.Errorf("could not remove the isolated staging project: %v", err)
		}
	})
	urls, err := driver.Up(ctx, env, config)
	if err != nil {
		t.Fatal(err)
	}
	health, err := driver.Health(ctx, env, config)
	if err != nil || !health.Healthy || health.API == nil || health.API.Status != "healthy" {
		t.Fatalf("Compose did not report a healthy API: %+v, %v", health, err)
	}
	dbName := databaseName(env.Slug)
	database, err := driver.command(ctx, project, env.Slug, 20*time.Second, nil,
		"exec", "-T", "db", "psql", "--no-psqlrc", "--tuples-only", "--no-align",
		"--username", "go_stage", "--dbname", dbName, "--command", "SELECT current_database()")
	if err != nil || strings.TrimSpace(string(database)) != dbName {
		t.Fatal("staging PostgreSQL did not serve its isolated database")
	}
	type routeCheck struct{ url, marker string }
	routes := []routeCheck{{urls.API + "/api/go-staging", "go-staging-api"}}
	if frontend {
		if health.App == nil || health.App.Status != "healthy" || urls.App == "" {
			t.Fatal("Compose did not report the live frontend")
		}
		routes = append(routes, routeCheck{urls.App + "/api/go-staging", "go-staging-api"},
			routeCheck{urls.App + "/go-frontend-route", "go-staging-frontend"})
	} else if health.App != nil || urls.App != "" {
		t.Fatal("standalone staging reported an unconfigured frontend")
	}
	for _, route := range routes {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, route.url, nil)
		if err != nil {
			t.Fatal(err)
		}
		client := http.Client{Timeout: 7 * time.Second}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, readErr := io.ReadAll(io.LimitReader(response.Body, 4096))
		_ = response.Body.Close()
		if readErr != nil || response.StatusCode != http.StatusOK || !strings.Contains(string(body), route.marker) {
			t.Fatalf("live route did not serve fixture %q, status %d", route.marker, response.StatusCode)
		}
	}
	listed, err := driver.List(ctx, config)
	if err != nil || len(listed) != 1 || listed[0].Slug != env.Slug || listed[0].APIURL != urls.API || listed[0].AppURL != urls.App {
		t.Fatalf("running staging metadata did not retain its URLs: %v", err)
	}
	logs, err := driver.Logs(ctx, env, config, staging.LogOptions{Service: staging.API, Tail: 10})
	if err != nil || !strings.Contains(strings.Join(logs.Lines, "\n"), "go-staging-api-started") {
		t.Fatalf("staging log tail did not include the fixture marker: %v", err)
	}
	if err := driver.Down(ctx, env, config); err != nil {
		t.Fatal(err)
	}
	if listed, err := driver.List(ctx, config); err != nil || len(listed) != 0 {
		t.Fatalf("isolated staging metadata remained after teardown: %v", err)
	}
}
