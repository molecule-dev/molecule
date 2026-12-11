package jwt_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/jwt"
)

func TestRSAKeyPairConcurrentStartupAndRecovery(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "go-jwt-keys")
	var workers sync.WaitGroup
	var pairs [4]jwt.KeyPair
	var failures [4]error
	for index := range pairs {
		workers.Go(func() { pairs[index], failures[index] = jwt.LoadOrCreateRSAKeyPair(t.Context(), directory) })
	}
	workers.Wait()
	for index, pair := range pairs {
		if failures[index] != nil || len(pair.PrivateKey) == 0 || len(pair.PublicKey) == 0 ||
			!bytes.Equal(pair.PrivateKey, pairs[0].PrivateKey) || !bytes.Equal(pair.PublicKey, pairs[0].PublicKey) {
			t.Fatal("concurrent startup did not return a single stable key pair")
		}
	}
	privateFile, publicFile := filepath.Join(directory, jwt.PrivateKeyFile), filepath.Join(directory, jwt.PublicKeyFile)
	if stat, err := os.Stat(privateFile); err != nil || stat.Mode().Perm() != 0o600 {
		t.Fatal("the private key file did not use owner-only permissions")
	}
	if err := os.Remove(publicFile); err != nil {
		t.Fatal("could not prepare incomplete public-key fixture")
	}
	repaired, err := jwt.LoadOrCreateRSAKeyPair(t.Context(), directory)
	if err != nil || !bytes.Equal(repaired.PrivateKey, pairs[0].PrivateKey) || !bytes.Equal(repaired.PublicKey, pairs[0].PublicKey) {
		t.Fatal("repairing the public half replaced an active signing key")
	}
	other, err := jwt.GenerateRSAKeyPair()
	if err != nil || os.WriteFile(publicFile, other.PublicKey, 0o644) != nil {
		t.Fatal("could not prepare mismatching public-key fixture")
	}
	if _, err := jwt.LoadOrCreateRSAKeyPair(t.Context(), directory); !errors.Is(err, jwt.ErrKeyConfiguration) {
		t.Fatal("a mismatched key pair was accepted")
	}
	if present, err := os.ReadFile(privateFile); err != nil || !bytes.Equal(present, repaired.PrivateKey) {
		t.Fatal("mismatching pair handling replaced the existing private key")
	}
	encoded, err := json.Marshal(repaired)
	if err != nil || bytes.Contains(encoded, []byte("PRIVATE KEY")) || strings.Contains(fmt.Sprintf("%#v", repaired), "PRIVATE KEY") {
		t.Fatal("private key material escaped through configuration diagnostics")
	}
}

func TestJWTEnvironmentSettingsAndExplicitKeys(t *testing.T) {
	t.Setenv("JWT_ALGORITHM", "HS384")
	t.Setenv("JWT_EXPIRES_TIME", "2400")
	t.Setenv("JWT_REFRESH_TIME", "480")
	settings := jwt.SettingsFromEnv(nil)
	if settings.Algorithm != jwt.HS384 || settings.Expiration != 40*time.Minute || settings.Refresh != 8*time.Minute {
		t.Fatal("JWT environment settings lost their configured values")
	}
	t.Setenv("JWT_ALGORITHM", "go-invalid-algorithm")
	t.Setenv("JWT_EXPIRES_TIME", "0")
	t.Setenv("JWT_REFRESH_TIME", "-1")
	settings = jwt.SettingsFromEnv(nil)
	if settings.Algorithm != jwt.RS256 || settings.Expiration != jwt.DefaultExpiration || settings.Refresh != jwt.DefaultRefresh {
		t.Fatal("invalid JWT environment settings did not use the stable defaults")
	}
	keys, err := jwt.GenerateRSAKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(t.TempDir(), "go-jwt-unused")
	t.Setenv("JWT_KEYS_DIR", directory)
	t.Setenv("JWT_PRIVATE_KEY", strings.ReplaceAll(string(keys.PrivateKey), "\n", `\n`))
	t.Setenv("JWT_PUBLIC_KEY", "")
	resolved, err := jwt.RSAKeyPairFromEnv(t.Context())
	if err != nil || !bytes.Equal(resolved.PrivateKey, keys.PrivateKey) || !bytes.Equal(resolved.PublicKey, keys.PublicKey) {
		t.Fatal("the public key was not derived from the explicitly configured private key")
	}
	if _, err := os.Stat(directory); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("explicit environment credentials unexpectedly wrote key material to disk")
	}
}
