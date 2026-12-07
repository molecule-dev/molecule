package env_test

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/secrets/env"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestLayeredEnvironmentSecrets(t *testing.T) {
	dir := t.TempDir()
	base, last := filepath.Join(dir, "go-base.env"), filepath.Join(dir, "go-local.env")
	const key, other = "GO_LAYERED_SECRETS_FIXTURE", "GO_LAYERED_SECRETS_AUX"
	t.Setenv(key, "go-env")
	t.Setenv(other, "")
	if err := os.WriteFile(base, []byte(key+"=go-base\nGO_LAYERED_SECRETS_ONLY_FILE=go-base-only\n"), 0600); err != nil {
		t.Fatal("could not create fixture layer")
	}
	if err := os.WriteFile(last, []byte("# go comment\n"+key+`="go-local\nvalue"`+"\n"+other+"='go literal'\n"), 0600); err != nil {
		t.Fatal("could not create fallback layer")
	}
	layers := []string{base, filepath.Join(dir, "go-optional.env"), last}
	defaultRead := env.New(env.Config{Layers: layers})
	if got, _, err := defaultRead.Get(t.Context(), key); got != "go-env" || err != nil {
		t.Fatal("default precedence lost existing environment values")
	}
	p := env.New(env.Config{Layers: layers, Override: true})
	values, err := p.GetMany(t.Context(), []string{key, other, "GO_LAYERED_SECRETS_ONLY_FILE"})
	if err != nil || values[key] != "go-local\nvalue" || values[other] != "go literal" || values["GO_LAYERED_SECRETS_ONLY_FILE"] != "go-base-only" {
		t.Fatal("layers did not merge in order or preserve dotenv quoting")
	}
	if err := p.SyncToEnv(t.Context(), []string{key}); err != nil || os.Getenv(key) != values[key] {
		t.Fatal("sync did not apply explicit precedence")
	}
	var wg sync.WaitGroup
	for _, binding := range []string{key, other} {
		wg.Go(func() {
			writer := env.New(env.Config{Layers: layers})
			if err := writer.Set(t.Context(), binding, "go space \\ tab\t\nline"); err != nil {
				t.Error("concurrent write failed")
			}
		})
	}
	wg.Wait()
	values, err = p.GetMany(t.Context(), []string{key, other})
	if err != nil || values[key] != "go space \\ tab\t\nline" || values[other] != values[key] {
		t.Fatal("concurrent updates lost a key or changed escaped bytes")
	}
	info, err := os.Stat(last)
	if err != nil || info.Mode().Perm()&0077 != 0 {
		t.Fatal("layer was given wider filesystem permissions")
	}
	baseContents, err := os.ReadFile(base)
	if err != nil || !strings.Contains(string(baseContents), "=go-base\n") {
		t.Fatal("updating the final layer changed the base layer")
	}
	if err := p.Set(t.Context(), "GO_INVALID\nKEY", "go-attempt"); !errors.Is(err, secrets.ErrInvalidName) {
		t.Fatal("dotenv key injection was accepted")
	}
	if err := p.Delete(t.Context(), key); err != nil {
		t.Fatal("could not remove secret from writable layer")
	}
	if _, present := os.LookupEnv(key); present {
		t.Fatal("delete retained process environment record")
	}
	if got, _, err := p.Get(t.Context(), key); got != "go-base" || err != nil {
		t.Fatal("deleting from the writable layer did not restore base fallback")
	}
}

func TestEnvWritableSymlink(t *testing.T) {
	dir := t.TempDir()
	target, link := filepath.Join(dir, "go-target.env"), filepath.Join(dir, "go-symlink.env")
	const name = "GO_LINKED_ENV_FIXTURE"
	t.Setenv(name, "go-environment")
	if err := os.WriteFile(target, []byte(name+"=go-before\n"), 0400); err != nil {
		t.Fatal("could not create fixture target")
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skip("filesystem cannot create symlinks")
	}
	p := env.New(env.Config{Path: link, Override: true})
	if err := p.Set(t.Context(), name, "go-invalid-write"); err == nil || os.Getenv(name) != "go-environment" {
		t.Fatal("read-only failure changed the environment")
	}
	if err := os.Chmod(target, 0600); err != nil {
		t.Fatal("could not restore fixture target permissions")
	}
	if err := p.Set(t.Context(), name, "go-changed"); err != nil {
		t.Fatal("could not update the symlink target")
	}
	info, err := os.Lstat(link)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("a write replaced the configured symlink")
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != name+"=go-changed\n" {
		t.Fatal("the symlink target lost the updated value")
	}
}
