package dockercompose

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestAPIDeploymentArtifacts(t *testing.T) {
	opts := APIDeploymentOptions{
		BuilderImage: "registry.example/go:1.26-alpine", RuntimeImage: "alpine:3.22",
		ModuleDirectory: "api", RuntimeDirectory: "app", RuntimePaths: []string{"app/dist", "api/config/public.json"},
		BuildPackages: []string{"build-base", "sqlite-dev"}, RuntimePackages: []string{"sqlite-libs"},
		BuildCommand:   []string{"go", "build", "-ldflags", "-X main.label=go's test", "-o", deploymentBinary, "."},
		RuntimeCommand: []string{"/usr/local/bin/api", "--label", "go's runtime"}, Port: 4812,
	}
	bundle, err := GenerateAPIDeploymentArtifacts(opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, fragment := range []string{
		"FROM registry.example/go:1.26-alpine AS compile",
		"RUN apk add --no-cache build-base sqlite-dev",
		"RUN apk add --no-cache sqlite-libs",
		"WORKDIR /src/api",
		`COPY --from=compile ["/src/api/.molecule/deploy/api","/usr/local/bin/api"]`,
		`COPY --from=compile --chown=molecule:molecule ["/src/app/dist","/srv/app/dist"]`,
		`COPY --from=compile --chown=molecule:molecule ["/src/api/config/public.json","/srv/api/config/public.json"]`,
		"WORKDIR /srv/app\nUSER molecule\nENV PORT=4812\nEXPOSE 4812",
		`ENTRYPOINT ["/usr/local/bin/api","--label","go's runtime"]`,
		"RUN <<'MOLECULE_GO_BUILD'\n" + bundle.BuildScript + "MOLECULE_GO_BUILD",
	} {
		if !strings.Contains(bundle.Dockerfile, fragment) {
			t.Errorf("generated Dockerfile is missing %q", fragment)
		}
	}
	if !strings.Contains(bundle.BuildScript, "'-X main.label=go'\\''s test'") ||
		!strings.Contains(bundle.Dockerignore, "**/.env*") || !strings.Contains(bundle.Dockerignore, "**/.keys") {
		t.Fatal("argv quoting or context exclusion was lost")
	}
	cmd := exec.CommandContext(t.Context(), "sh", "-n")
	cmd.Stdin = strings.NewReader(bundle.BuildScript)
	if err := cmd.Run(); err != nil {
		t.Fatalf("the standalone build script does not parse: %v", err)
	}
}

func TestAPIDeploymentArtifactsRejectUnsafeInputs(t *testing.T) {
	for _, invalid := range []APIDeploymentOptions{
		{RuntimeCommand: []string{"", "--serve"}},
		{BuildCommand: []string{"go", "build\nFROM foreign"}},
		{RuntimeDirectory: "../go-project"},
		{RuntimePaths: []string{"/etc/passwd"}},
		{RuntimePaths: []string{"."}},
		{BuilderImage: "alpine AS second"},
		{RuntimePackages: []string{"--allow-untrusted"}},
		{Port: 65536},
	} {
		if artifacts, err := GenerateAPIDeploymentArtifacts(invalid); err == nil || artifacts != (APIDeploymentArtifacts{}) {
			t.Fatal("unsafe option produced a Dockerfile or shell script")
		}
	}
}

func TestAPIDeploymentBuildScriptCompilesStandalone(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	root := t.TempDir()
	writeDeploymentFiles(t, root, map[string]string{
		"go.mod":  "module example.test/go-deployment\n\ngo 1.26.0\n",
		"main.go": "package main\nimport \"fmt\"\nfunc main() { fmt.Println(\"go-standalone\") }\n",
	})
	bundle, err := GenerateAPIDeploymentArtifacts(APIDeploymentOptions{})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "sh")
	command.Dir, command.Stdin = root, strings.NewReader(bundle.BuildScript)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("standalone Go deployment build failed: %v\n%s", err, output)
	}
	binary := exec.CommandContext(ctx, "./"+deploymentBinary)
	binary.Dir = root
	if output, err := binary.Output(); err != nil || !bytes.Equal(output, []byte("go-standalone\n")) {
		t.Fatalf("generated script did not build an executable: %v", err)
	}
}

func TestLiveAPIDeploymentArtifact(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STAGING_UP") != "1" {
		t.Skip("requires an opted-in Docker build and the staging images")
	}
	root := t.TempDir()
	bundle, err := GenerateAPIDeploymentArtifacts(APIDeploymentOptions{
		ModuleDirectory: "api", RuntimeDirectory: "app", RuntimePaths: []string{"app/dist"},
		RuntimeCommand: []string{"/usr/local/bin/api", "--go-smoke"}, Port: 4812,
	})
	if err != nil {
		t.Fatal(err)
	}
	writeDeploymentFiles(t, root, map[string]string{
		"Dockerfile":         bundle.Dockerfile,
		".dockerignore":      bundle.Dockerignore,
		"api/go.mod":         "module example.test/go-deployment\n\ngo 1.26.0\n",
		"app/dist/index.txt": "go-web-output",
		"api/main.go": `package main
import (
 "fmt"
 "os"
)
func main() {
  content, err := os.ReadFile("dist/index.txt")
  if err != nil || string(content) != "go-web-output" || os.Getuid() == 0 ||
    os.Getenv("PORT") != "4812" || len(os.Args) != 2 || os.Args[1] != "--go-smoke" {
    os.Exit(1)
  }
  fmt.Println("go-docker-nonroot-deployment-ready")
}
`,
	})
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
	defer cancel()
	name := "go-staging-artifact-" + uuid.New()[:12]
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if _, err := runDocker(cleanup, root, []string{"image", "inspect", name}, nil); err == nil {
			if _, err := runDocker(cleanup, root, []string{"image", "rm", name}, nil); err != nil {
				t.Errorf("could not remove the isolated deployment fixture image: %v", err)
			}
		}
	})
	if _, err := runDocker(ctx, root, []string{"build", "--quiet", "--tag", name, "."}, nil); err != nil {
		t.Fatalf("generated deployment Dockerfile did not build: %v", err)
	}
	output, err := runDocker(ctx, root, []string{"run", "--rm", "--network", "none", name}, nil)
	if err != nil || !strings.Contains(string(output), "go-docker-nonroot-deployment-ready") {
		t.Fatalf("generated image did not preserve the nonroot process, frontend files, port and argv: %v", err)
	}
}

func writeDeploymentFiles(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, contents := range files {
		target := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
}
