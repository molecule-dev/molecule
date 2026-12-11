package dockercompose

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/staging"
	"github.com/molecule-dev/molecule/go/utilities/stagingstate"
)

func projectLayout(root *os.Root) (Layout, error) {
	present := func(name string) bool {
		info, err := root.Stat(name)
		return err == nil && info.Mode().IsRegular()
	}
	if present("api/go.mod") {
		frontend := present("app/package.json")
		if frontend && (!present("package.json") || !present("package-lock.json")) {
			return Layout{}, errors.New("staging compose: the frontend requires a workspace package.json and package-lock.json")
		}
		return Layout{APIContext: "api", Frontend: frontend}, nil
	}
	if present("go.mod") {
		return Layout{APIContext: "."}, nil
	}
	return Layout{}, errors.New("staging compose: the Go API requires go.mod")
}

func writeArtifact(root *os.Root, name string, bytes []byte) error {
	dir := filepath.Dir(name)
	if err := root.MkdirAll(dir, 0700); err != nil {
		return err
	}
	temporary := filepath.Join(dir, ".stage-"+rand.Text())
	file, err := root.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(temporary)
	_, err = file.Write(bytes)
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	return root.Rename(temporary, name)
}

func privateToken() string {
	var raw [32]byte
	rand.Read(raw[:])
	return base64.RawURLEncoding.EncodeToString(raw[:])
}

func ensureCredentials(root *os.Root, slug string) error {
	directory := filepath.Join(workDir, slug)
	if err := root.MkdirAll(directory, 0700); err != nil {
		return err
	}
	if err := writeArtifact(root, filepath.Join(directory, ".gitignore"), []byte(".env.private\n.env.database\n")); err != nil {
		return err
	}
	dbPath, apiPath := filepath.Join(directory, ".env.database"), filepath.Join(directory, ".env.private")
	contents, err := readCredential(root, dbPath)
	if errors.Is(err, fs.ErrNotExist) {
		contents = []byte("POSTGRES_PASSWORD=" + privateToken() + "\n")
		if err = writeArtifact(root, dbPath, contents); err != nil {
			return err
		}
	}
	if err != nil {
		return err
	}
	password, ok := strings.CutPrefix(strings.TrimSpace(string(contents)), "POSTGRES_PASSWORD=")
	if !ok || !validCredential(password) {
		return errors.New("staging compose: database credentials file is invalid")
	}
	apiCredentials, err := readCredential(root, apiPath)
	if errors.Is(err, fs.ErrNotExist) {
		return writeArtifact(root, apiPath, []byte("JWT_SECRET="+privateToken()+"\nDATABASE_URL=postgresql://go_stage:"+password+"@db:5432/"+databaseName(slug)+"?sslmode=disable\n"))
	}
	if err != nil {
		return err
	}
	lines := stringLines(string(apiCredentials))
	if len(lines) != 2 || !strings.HasPrefix(lines[0], "JWT_SECRET=") || !validCredential(strings.TrimPrefix(lines[0], "JWT_SECRET=")) ||
		lines[1] != "DATABASE_URL=postgresql://go_stage:"+password+"@db:5432/"+databaseName(slug)+"?sslmode=disable" {
		return errors.New("staging compose: API credentials file is invalid")
	}
	return nil
}

func readCredential(root *os.Root, name string) ([]byte, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 4096 || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("staging compose: private environment file needs restrictive permissions")
	}
	return root.ReadFile(name)
}

func validCredential(value string) bool {
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(value)
	return err == nil && len(decoded) == 32
}

func reserve(ctx context.Context, config staging.Config, env staging.Environment, created string, state *stagingstate.Store) (stagingstate.Record, error) {
	previous, exists, err := state.Get(ctx, env.Slug)
	if err != nil {
		return stagingstate.Record{}, err
	}
	if exists && (previous.Branch != env.Branch || previous.Driver != driverName) {
		return stagingstate.Record{}, stagingstate.ErrEnvironmentConflict
	}
	if env.CreatedAt == "" {
		env.CreatedAt = previous.CreatedAt
	}
	if env.CreatedAt == "" {
		env.CreatedAt = created
	}
	var ports stagingstate.Ports
	for name, destination := range map[string]*int{"apiPort": &ports.API, "appPort": &ports.App, "dbPort": &ports.DB} {
		port, err := metadataPort(env.DriverMeta, name)
		if err != nil {
			return stagingstate.Record{}, err
		}
		*destination = port
	}
	record := stagingstate.Record{Slug: env.Slug, Branch: env.Branch, Driver: driverName, CreatedAt: env.CreatedAt, UpdatedAt: created,
		Status: stagingstate.Creating, DriverMeta: env.DriverMeta, Ports: ports}
	if config.PortRange != nil && ports == (stagingstate.Ports{}) {
		return state.Reserve(ctx, record, *config.PortRange)
	}
	if exists && previous.Ports != (stagingstate.Ports{}) {
		record.Ports = previous.Ports
	} else {
		record.Ports = stagingstate.Ports{API: portOrFallback(ports.API, 4001, env.Slug), App: portOrFallback(ports.App, 5174, env.Slug), DB: portOrFallback(ports.DB, 5433, env.Slug)}
	}
	err = state.Add(ctx, record)
	return record, err
}

func portOrFallback(port, base int, slug string) int {
	if port != 0 {
		return port
	}
	return FallbackPort(base, slug, 100)
}

func (d *Driver) Up(ctx context.Context, env staging.Environment, config staging.Config) (staging.URLs, error) {
	project, err := openProject(config)
	if err != nil {
		return staging.URLs{}, err
	}
	store, err := stagingstate.Open(project)
	if err != nil {
		return staging.URLs{}, err
	}
	var result staging.URLs
	err = lockEnvironment(ctx, project, env.Slug, func(root *os.Root) error {
		layout, err := projectLayout(root)
		if err != nil {
			return err
		}
		injected, err := stagedGoPackages(root, layout.APIContext)
		if err != nil {
			return err
		}
		layout.offlineEmbeddings, err = detectOfflineEmbeddings(ctx, root, project, layout.APIContext, injected, config.EnvOverrides)
		if err != nil {
			return err
		}
		layout.managedPGlite, err = detectManagedPGlite(root, layout.APIContext, injected)
		if err != nil {
			return err
		}
		now := d.clock().UTC().Format(time.RFC3339Nano)
		record, err := reserve(ctx, config, env, now, store)
		if err != nil {
			return err
		}
		env.CreatedAt = record.CreatedAt
		deploymentErr := d.deploy(ctx, root, project, env, record.Ports, layout, config.EnvOverrides)
		record.Status = stagingstate.Error
		if deploymentErr == nil {
			record.Status = stagingstate.Running
			record.URLs.API = "http://localhost:" + strconv.Itoa(record.Ports.API)
			if layout.Frontend {
				record.URLs.App = "http://localhost:" + strconv.Itoa(record.Ports.App)
			}
			result = record.URLs
		}
		updated, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		record.UpdatedAt = d.clock().UTC().Format(time.RFC3339Nano)
		return errors.Join(deploymentErr, store.Add(updated, record))
	})
	return result, err
}

func (d *Driver) deploy(ctx context.Context, root *os.Root, project string, env staging.Environment, ports stagingstate.Ports, layout Layout, overrides map[string]string) error {
	artifact, err := Generate(env, ports, layout, slices.Sorted(maps.Keys(overrides)))
	if err != nil {
		return err
	}
	if err := ensureCredentials(root, env.Slug); err != nil {
		return err
	}
	for name, contents := range artifact.Files {
		if err := writeArtifact(root, filepath.Join(workDir, env.Slug, name), []byte(contents)); err != nil {
			return err
		}
	}
	if err := writeArtifact(root, composePath(env.Slug), artifact.Compose); err != nil {
		return err
	}
	_, err = d.command(ctx, project, env.Slug, 15*time.Minute, overrides, "up", "--detach", "--build", "--wait")
	return err
}

func (d *Driver) Down(ctx context.Context, env staging.Environment, config staging.Config) error {
	project, err := openProject(config)
	if err != nil {
		return err
	}
	return lockEnvironment(ctx, project, env.Slug, func(root *os.Root) error {
		if _, err := root.Stat(composePath(env.Slug)); err == nil {
			if _, err := d.command(ctx, project, env.Slug, 2*time.Minute, config.EnvOverrides, "down", "--volumes"); err != nil {
				return err
			}
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		for _, name := range []string{"Dockerfile.api", "Dockerfile.api.dockerignore", "Dockerfile.app", "Dockerfile.app.dockerignore", "web/nginx.conf", ".env.private", ".env.database", ".gitignore", "web"} {
			if err := root.Remove(filepath.Join(workDir, env.Slug, name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
		}
		if err := root.Remove(composePath(env.Slug)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		store, err := stagingstate.Open(project)
		if err != nil {
			return err
		}
		return store.Remove(ctx, env.Slug)
	})
}
