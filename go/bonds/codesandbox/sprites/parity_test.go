package sprites

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	fly "github.com/superfly/sprites-go"
)

func decodePrintfTarget(cmd, target string) string {
	re := regexp.MustCompile(`printf %s '([^']+)' \| base64 -d > ` + regexp.QuoteMeta(target))
	m := re.FindStringSubmatch(cmd)
	if len(m) != 2 {
		return ""
	}
	b, err := base64.StdEncoding.DecodeString(m[1])
	if err != nil {
		return ""
	}
	return string(b)
}

func TestSpritesNamesStatusPlatformEnvAndAccessShim(t *testing.T) {
	if got, err := SpriteNameFor("mol-", "abc-123"); err != nil || got != "mol-abc-123" {
		t.Fatalf("SpriteNameFor clean: (%q, %v)", got, err)
	}
	if got, err := SpriteNameFor("mol-", "My_Project!!id"); err != nil || got != "mol-my-project-id" {
		t.Fatalf("SpriteNameFor normalize: (%q, %v)", got, err)
	}
	if got, err := SpriteNameFor("mol-", "--x--"); err != nil || got != "mol-x" {
		t.Fatalf("SpriteNameFor trim dashes: (%q, %v)", got, err)
	}
	if got, err := SpriteNameFor("mol-", strings.Repeat("a", 200)); err != nil || len(got) > 63 {
		t.Fatalf("SpriteNameFor length bound: (%d, %v)", len(got), err)
	}
	if _, err := SpriteNameFor("mol-", "!!!"); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for empty sanitized name, got %v", err)
	}

	if MapSpriteStatus("RUNNING") != codesandbox.Running ||
		MapSpriteStatus("warm") != codesandbox.Sleeping ||
		MapSpriteStatus("cold") != codesandbox.Stopped ||
		MapSpriteStatus("provisioning") != codesandbox.Creating ||
		MapSpriteStatus("") != codesandbox.Creating {
		t.Fatal("MapSpriteStatus mismatch")
	}

	rendered, err := RenderPlatformEnv(map[string]string{
		"A": "it's",
		"B": "line1\nrm -rf /\r",
	})
	if err != nil {
		t.Fatalf("RenderPlatformEnv failed: %v", err)
	}
	if !strings.Contains(rendered, `export A='it'"'"'s'`) || !strings.Contains(rendered, "export B='line1rm -rf /'\n") {
		t.Fatalf("RenderPlatformEnv output unexpected: %q", rendered)
	}
	for _, bad := range []string{"X\nevil", "A`id`", "A$(id)", "A B", "1ABC", "", "A;B", "A=B"} {
		if _, err := RenderPlatformEnv(map[string]string{bad: "v"}); !errors.Is(err, codesandbox.ErrInput) {
			t.Fatalf("expected ErrInput for bad env key %q, got %v", bad, err)
		}
	}

	// Stub server verifying Create resources mapping + platform env + access shim + pre-create env validation.
	var mu sync.Mutex
	var createdBodies []map[string]any
	var execCommands []string
	var spriteCreated bool

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/exec") {
			conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			cmds := r.URL.Query()["cmd"]
			mu.Lock()
			execCommands = append(execCommands, strings.Join(cmds, " "))
			mu.Unlock()
			_ = conn.WriteMessage(websocket.BinaryMessage, []byte{byte(fly.StreamExit), 0})
			return
		}
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sprites":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			createdBodies = append(createdBodies, body)
			spriteCreated = true
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(fly.SpriteInfo{
				Name:   body["name"].(string),
				Status: "running",
				URL:    "https://mol-p1.sprites.app",
				Labels: toStringSlice(body["labels"]),
			})
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/sprites/"):
			if !spriteCreated {
				http.NotFound(w, r)
				return
			}
			name := strings.TrimPrefix(r.URL.Path, "/v1/sprites/")
			_ = json.NewEncoder(w).Encode(fly.SpriteInfo{
				Name:   name,
				Status: "running",
				URL:    "https://mol-p1.sprites.app",
				Labels: toStringSlice(createdBodies[len(createdBodies)-1]["labels"]),
			})
		default:
			t.Errorf("unexpected sprites request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	provider, err := New(Config{
		Token:                 "go-sprite-fixture",
		BaseURL:               server.URL,
		NamePrefix:            "mol-",
		PublicURL:             true,
		ExtraViteAllowedHosts: []string{".mlcl.dev"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// Refuses bad env variable name BEFORE any Sprite is created.
	if _, err := provider.Create(ctx, codesandbox.Create{ProjectID: "p1", Env: map[string]string{"X\nevil": "v"}}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for invalid env key, got %v", err)
	}
	if len(createdBodies) != 0 {
		t.Fatal("sprite was created despite invalid env key")
	}

	// Refuses Template instead of silently booting base image.
	if _, err := provider.Create(ctx, codesandbox.Create{ProjectID: "p1", Template: "tpl-x"}); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported for Template, got %v", err)
	}

	// Creates Sprite with resources (MB -> GB ceil) and writes access shim + /etc/mol/env preserving caller NODE_OPTIONS.
	_, err = provider.Create(ctx, codesandbox.Create{
		ProjectID: "p1",
		Env:       map[string]string{"K": "v", "NODE_OPTIONS": "--max-old-space-size=4096"},
		Resources: codesandbox.ResourceLimits{CPU: 2, MemoryMB: 2048, DiskMB: 1500},
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if len(createdBodies) != 1 {
		t.Fatalf("expected 1 sprite create, got %d", len(createdBodies))
	}
	cfgMap, _ := createdBodies[0]["config"].(map[string]any)
	if cfgMap["cpus"] != float64(2) || cfgMap["ram_mb"] != float64(2048) || cfgMap["storage_gb"] != float64(2) {
		t.Fatalf("resource config mismatch: %+v", cfgMap)
	}
	if createdBodies[0]["wait_for_capacity"] != true {
		t.Fatalf("expected wait_for_capacity=true, got %+v", createdBodies[0]["wait_for_capacity"])
	}
	if len(execCommands) != 1 {
		t.Fatalf("expected 1 platform env exec, got %d", len(execCommands))
	}
	shim := decodePrintfTarget(execCommands[0], AccessShimPath)
	if !strings.Contains(shim, "fs.accessSync =") || !strings.Contains(shim, "fs.existsSync =") || !strings.Contains(shim, "err.code === 'EACCES'") {
		t.Fatalf("decoded access shim missing patches: %q", shim)
	}
	envFile := decodePrintfTarget(execCommands[0], PlatformEnvPath)
	if !strings.Contains(envFile, "export K='v'") ||
		!strings.Contains(envFile, "export VITE_ALLOWED_HOSTS='.sprites.app,.mlcl.dev'") ||
		!strings.Contains(envFile, "export NODE_OPTIONS='--max-old-space-size=4096 --require "+AccessShimPath+"'") {
		t.Fatalf("decoded /etc/mol/env unexpected: %q", envFile)
	}
}

func TestSpritesSetResourcesAndImportFiles(t *testing.T) {
	const name = "mol-res-1"
	const route = "/v1/sprites/" + name
	var mu sync.Mutex
	var resourcePolicies []map[string]any
	var uploadedPath string
	var uploadedBytes []byte
	var deletedPath string
	var extractCmd string

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == route+"/exec" {
			conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			mu.Lock()
			extractCmd = strings.Join(r.URL.Query()["cmd"], " ")
			mu.Unlock()
			_ = conn.WriteMessage(websocket.BinaryMessage, []byte{byte(fly.StreamExit), 0})
			return
		}
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "GET " + route:
			_ = json.NewEncoder(w).Encode(fly.SpriteInfo{
				Name:   name,
				Status: "running",
				URL:    "https://mol-res-1.sprites.app",
				Labels: []string{encode(projectTag, "res-1")},
			})
		case "POST " + route + "/policy/resources":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			resourcePolicies = append(resourcePolicies, body)
			w.WriteHeader(http.StatusNoContent)
		case "PUT " + route + "/fs/write":
			uploadedPath = r.URL.Query().Get("path")
			uploadedBytes, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusOK)
		case "DELETE " + route + "/fs/delete":
			deletedPath = r.URL.Query().Get("path")
			w.WriteHeader(http.StatusOK)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	provider, err := New(Config{Token: "go-sprite-fixture", BaseURL: server.URL, NamePrefix: "mol-"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	box, err := provider.Get(ctx, name)
	if err != nil {
		t.Fatal(err)
	}

	// Start/Stop/OnFileChange are valid no-ops.
	lc := box.(codesandbox.LifecycleController)
	if err := lc.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := lc.Stop(ctx); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	box.(codesandbox.FileWatcher).OnFileChange(func(codesandbox.FileChangeEvent) {})()

	// SetResources applies memory limit and rejects CPU/disk.
	adjuster := box.(codesandbox.ResourceAdjuster)
	if err := adjuster.SetResources(ctx, codesandbox.ResourceLimits{CPU: 4}); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported for CPU adjustment, got %v", err)
	}
	if err := adjuster.SetResources(ctx, codesandbox.ResourceLimits{DiskMB: 10000}); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported for DiskMB adjustment, got %v", err)
	}
	if err := adjuster.SetResources(ctx, codesandbox.ResourceLimits{MemoryMB: 4096}); err != nil {
		t.Fatalf("SetResources(MemoryMB) failed: %v", err)
	}
	if len(resourcePolicies) != 1 {
		t.Fatalf("expected 1 resource policy POST, got %d", len(resourcePolicies))
	}
	mem, _ := resourcePolicies[0]["memory"].(map[string]any)
	if mem["limit_mb"] != float64(4096) {
		t.Fatalf("unexpected memory policy body: %+v", resourcePolicies[0])
	}

	// ImportFiles uploads sanitized tar and extracts with ownership/permission bits masked, then deletes temp file.
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	data := []byte("sprite-file")
	_ = tw.WriteHeader(&tar.Header{Name: "app/index.js", Mode: 0755, Size: int64(len(data))})
	_, _ = tw.Write(data)
	_ = tw.Close()

	importer := box.(codesandbox.ArchiveImporter)
	if err := importer.ImportFiles(ctx, "/workspace/my-app", bytes.NewReader(tarBuf.Bytes()), codesandbox.ArchiveOptions{}); err != nil {
		t.Fatalf("ImportFiles failed: %v", err)
	}
	if !strings.HasPrefix(uploadedPath, "/tmp/mol-import-") || len(uploadedBytes) == 0 || deletedPath != uploadedPath {
		t.Fatalf("ImportFiles temp handling mismatch: uploaded=%q len=%d deleted=%q", uploadedPath, len(uploadedBytes), deletedPath)
	}
	if !strings.Contains(extractCmd, "tar -xf") || !strings.Contains(extractCmd, "-C '/workspace/my-app'") || !strings.Contains(extractCmd, "--no-same-owner --no-same-permissions") {
		t.Fatalf("ImportFiles extract command mismatch: %q", extractCmd)
	}
}

func TestSpritesEnsureServiceReconciliation(t *testing.T) {
	const name = "mol-svc-1"
	const route = "/v1/sprites/" + name
	var mu sync.Mutex
	services := map[string]ServiceSpec{}
	var stops, deletes, puts []string
	applyPut := true
	stopReturns409 := false

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		svcPrefix := route + "/services/"
		switch {
		case r.Method == http.MethodGet && r.URL.Path == route:
			_ = json.NewEncoder(w).Encode(fly.SpriteInfo{
				Name:   name,
				Status: "running",
				URL:    "https://mol-svc-1.sprites.app",
				Labels: []string{encode(projectTag, "svc-1")},
			})
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, svcPrefix):
			svcName := strings.TrimPrefix(r.URL.Path, svcPrefix)
			spec, ok := services[svcName]
			if !ok {
				http.NotFound(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(spec)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, svcPrefix) && strings.HasSuffix(r.URL.Path, "/stop"):
			svcName := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, svcPrefix), "/stop")
			stops = append(stops, svcName)
			if stopReturns409 {
				w.WriteHeader(http.StatusConflict)
				return
			}
			_, _ = io.WriteString(w, `{"type":"stopped"}`+"\n")
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, svcPrefix):
			svcName := strings.TrimPrefix(r.URL.Path, svcPrefix)
			deletes = append(deletes, svcName)
			if applyPut {
				delete(services, svcName)
			}
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, svcPrefix):
			svcName := strings.TrimPrefix(r.URL.Path, svcPrefix)
			puts = append(puts, svcName)
			var spec ServiceSpec
			_ = json.NewDecoder(r.Body).Decode(&spec)
			spec.Name = svcName
			if applyPut {
				services[svcName] = spec
			}
			_, _ = io.WriteString(w, `{"type":"complete"}`+"\n")
		default:
			t.Errorf("unexpected service request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	provider, err := New(Config{Token: "go-sprite-fixture", BaseURL: server.URL, NamePrefix: "mol-"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	box, err := provider.Get(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	mgr := box.(ServiceManager)
	port5173 := 5173
	vite := ServiceSpec{
		Name:     "vite",
		Cmd:      "npx",
		Args:     []string{"vite", "--host", "0.0.0.0", "--port", "5173"},
		Dir:      "/workspace/my-app/app",
		Env:      map[string]string{"BROWSER": "none"},
		HTTPPort: &port5173,
	}

	// 1) Creates missing service.
	if err := mgr.EnsureService(ctx, vite); err != nil {
		t.Fatalf("create missing service failed: %v", err)
	}
	if len(puts) != 1 || len(stops) != 0 {
		t.Fatalf("unexpected create calls: puts=%v stops=%v", puts, stops)
	}

	// 2) No-op when definition matches.
	if err := mgr.EnsureService(ctx, vite); err != nil {
		t.Fatalf("no-op EnsureService failed: %v", err)
	}
	if len(puts) != 1 || len(stops) != 0 {
		t.Fatalf("expected no-op on identical service: puts=%v stops=%v", puts, stops)
	}

	// 3) Reconciles changed dir/port/env via stop + delete + recreate (tolerating 409 stop).
	mu.Lock()
	stopReturns409 = true
	mu.Unlock()
	port5174 := 5174
	updated := vite
	updated.HTTPPort = &port5174
	updated.Dir = "/workspace/v2/app"
	if err := mgr.EnsureService(ctx, updated); err != nil {
		t.Fatalf("reconcile service failed: %v", err)
	}
	if !slices.Equal(stops, []string{"vite"}) || !slices.Equal(deletes, []string{"vite"}) || len(puts) != 2 {
		t.Fatalf("reconcile sequence mismatch: stops=%v deletes=%v puts=%v", stops, deletes, puts)
	}

	// 4) Errors when readback shows stale definition (the silently-kept running-PUT trap).
	mu.Lock()
	applyPut = false
	mu.Unlock()
	stale := updated
	stale.Dir = "/workspace/v3/app"
	if err := mgr.EnsureService(ctx, stale); !errors.Is(err, codesandbox.ErrOutput) || !strings.Contains(err.Error(), "did not take") {
		t.Fatalf("expected ErrOutput 'did not take', got %v", err)
	}
}

func TestSpritesVerifyEgressAndPropagation(t *testing.T) {
	rules := []NetworkRule{{Domain: "registry.npmjs.org", Action: "allow"}}
	zero := time.Duration(0)
	shortProp := 500 * time.Millisecond

	runProbe := func(t *testing.T, cfgRules []NetworkRule, prop *time.Duration, failCreate bool, answer func(host string) bool) (codesandbox.EgressVerdict, bool) {
		t.Helper()
		var mu sync.Mutex
		var createdName string
		var deleted atomic.Bool
		var labels []string
		var storedRules []NetworkRule

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/exec") {
				conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				cmd := strings.Join(r.URL.Query()["cmd"], " ")
				host := ""
				if m := regexp.MustCompile(`https://([^ ]+)`).FindStringSubmatch(cmd); len(m) == 2 {
					host = m[1]
				}
				out := "BLOCKED\n"
				if answer(host) {
					out = "OK\n"
				}
				_ = conn.WriteMessage(websocket.BinaryMessage, append([]byte{byte(fly.StreamStdout)}, []byte(out)...))
				_ = conn.WriteMessage(websocket.BinaryMessage, []byte{byte(fly.StreamExit), 0})
				return
			}
			mu.Lock()
			defer mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/sprites":
				if failCreate {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				createdName = body["name"].(string)
				labels = toStringSlice(body["labels"])
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(fly.SpriteInfo{Name: createdName, Status: "running", Labels: labels})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/sprites/"+createdName:
				_ = json.NewEncoder(w).Encode(fly.SpriteInfo{Name: createdName, Status: "running", Labels: labels})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/sprites/"+createdName+"/policy/network":
				var body struct {
					Rules []NetworkRule `json:"rules"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				storedRules = body.Rules
				w.WriteHeader(http.StatusNoContent)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/sprites/"+createdName+"/policy/network":
				_ = json.NewEncoder(w).Encode(map[string]any{"rules": storedRules})
			case r.Method == http.MethodDelete && r.URL.Path == "/v1/sprites/"+createdName:
				deleted.Store(true)
				w.WriteHeader(http.StatusNoContent)
			default:
				t.Errorf("unexpected probe request %s %s", r.Method, r.URL.Path)
				w.WriteHeader(http.StatusBadRequest)
			}
		}))
		t.Cleanup(server.Close)

		p, err := New(Config{
			Token:              "go-sprite-fixture",
			BaseURL:            server.URL,
			NamePrefix:         "mol-",
			NetworkRules:       cfgRules,
			EgressPropagation:  prop,
			EgressPollInterval: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}
		verdict, err := p.VerifyEgress(context.Background())
		if err != nil {
			t.Fatalf("VerifyEgress error: %v", err)
		}
		return verdict, deleted.Load()
	}

	t.Run("filtered-and-reaped", func(t *testing.T) {
		v, deleted := runProbe(t, rules, &zero, false, func(host string) bool { return host == "registry.npmjs.org" })
		if v.State != codesandbox.EgressFiltered || !deleted {
			t.Fatalf("expected filtered+deleted, got (%+v, deleted=%v)", v, deleted)
		}
	})
	t.Run("open-canary-reachable", func(t *testing.T) {
		v, deleted := runProbe(t, rules, &zero, false, func(string) bool { return true })
		if v.State != codesandbox.EgressOpen || !deleted {
			t.Fatalf("expected open+deleted, got (%+v, deleted=%v)", v, deleted)
		}
	})
	t.Run("waits-out-propagation", func(t *testing.T) {
		var canaryCalls atomic.Int32
		v, _ := runProbe(t, rules, &shortProp, false, func(host string) bool {
			if host == "registry.npmjs.org" {
				return true
			}
			return canaryCalls.Add(1) == 1
		})
		if v.State != codesandbox.EgressFiltered || canaryCalls.Load() < 2 {
			t.Fatalf("expected propagation wait to resolve filtered, got (%+v, canaryCalls=%d)", v, canaryCalls.Load())
		}
	})
	t.Run("no-rules-is-open-with-remediation", func(t *testing.T) {
		v, _ := runProbe(t, nil, &zero, false, func(string) bool { return true })
		if v.State != codesandbox.EgressOpen || !strings.Contains(v.Remediation, "defaultNetworkRules") {
			t.Fatalf("expected open with remediation, got %+v", v)
		}
	})
	t.Run("both-blocked-is-inconclusive", func(t *testing.T) {
		v, _ := runProbe(t, rules, &zero, false, func(string) bool { return false })
		if v.State != codesandbox.EgressInconclusive {
			t.Fatalf("expected inconclusive when both targets fail, got %+v", v)
		}
	})
	t.Run("create-failure-is-inconclusive", func(t *testing.T) {
		v, _ := runProbe(t, rules, &zero, true, func(string) bool { return false })
		if v.State != codesandbox.EgressInconclusive || !strings.Contains(v.Detail, "could not run") {
			t.Fatalf("expected inconclusive on create failure, got %+v", v)
		}
	})
}

func toStringSlice(raw any) []string {
	arr, _ := raw.([]any)
	out := make([]string, 0, len(arr))
	for _, v := range arr {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}
