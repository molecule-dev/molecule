package dockercompose

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestLiveStagingFrontendRoutingAndCache(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STAGE_NGINX") != "1" {
		t.Skip("requires the pinned staging Nginx image in a local Docker Engine")
	}
	root := t.TempDir()
	public := filepath.Join(root, "public")
	assets := filepath.Join(public, "assets")
	if err := os.MkdirAll(assets, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(public, "index.html"), []byte("go-react-shell"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assets, "go-app-a783b.js"), []byte("go-static-asset"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{filepath.Join(public, "index.html"), filepath.Join(assets, "go-app-a783b.js")} {
		if err := os.Chmod(file, 0644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(assets, 0755); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "nginx.conf")
	upstream := "\nserver { listen 4000; location /api/ { return 200 'go-staged-api'; } }\n"
	if err := os.WriteFile(config, []byte(GenerateNginxConfig()+upstream), 0644); err != nil {
		t.Fatal(err)
	}
	name := "go-staging-nginx-" + uuid.New()[:12]
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	args := []string{"create", "--pull=never", "--name", name, "--network", "none", "--add-host", "api:127.0.0.1", imageNginx}
	if _, err := runDocker(ctx, root, args, nil); err != nil {
		t.Fatalf("create scoped staging Nginx fixture: %v", err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		if _, err := runDocker(cleanup, root, []string{"rm", "--force", name}, nil); err != nil {
			t.Errorf("remove scoped staging Nginx fixture: %v", err)
		}
	})
	for _, args := range [][]string{
		{"cp", config, name + ":/etc/nginx/conf.d/default.conf"},
		{"cp", public + "/.", name + ":/usr/share/nginx/html"},
		{"start", name},
	} {
		if _, err := runDocker(ctx, root, args, nil); err != nil {
			t.Fatalf("%s scoped staging Nginx fixture: %v", args[0], err)
		}
	}
	request := func(path string) string {
		requestCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		output, err := runDocker(requestCtx, root, []string{"exec", name, "sh", "-c", `wget -Y off -S -O - "http://127.0.0.1$1" 2>&1 || true`, "go-stage-http", path}, nil)
		if err != nil {
			return err.Error()
		}
		return strings.ToLower(string(output))
	}
	for response := request("/"); !strings.Contains(response, "go-react-shell"); response = request("/") {
		select {
		case <-ctx.Done():
			t.Fatalf("staging frontend did not become available: %s", response)
		case <-time.After(50 * time.Millisecond):
		}
	}
	for _, probe := range []struct{ path, status, cache, body string }{
		{"/settings/go-user", "200 ok", "cache-control: no-cache", "go-react-shell"},
		{"/assets/go-app-a783b.js", "200 ok", "cache-control: public, max-age=31536000, immutable", "go-static-asset"},
		{"/assets/go-missing.js", "404 not found", "", ""},
		{"/api/go-ready", "200 ok", "", "go-staged-api"},
	} {
		result := request(probe.path)
		if !strings.Contains(result, probe.status) || !strings.Contains(result, probe.cache) || !strings.Contains(result, probe.body) ||
			probe.body == "" && strings.Contains(result, "go-react-shell") {
			t.Errorf("staging frontend returned the wrong routing or caching response for %s: %s", probe.path, result)
		}
	}
}
