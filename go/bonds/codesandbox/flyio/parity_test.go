package flyio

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
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

// memoryObjectStore is a deterministic in-memory ObjectStore for stub tests.
type memoryObjectStore struct {
	mu      sync.Mutex
	prefix  string
	objects map[string]struct {
		data []byte
		mod  time.Time
	}
	baseURL string
}

func newMemoryObjectStore(prefix, baseURL string) *memoryObjectStore {
	return &memoryObjectStore{
		prefix: prefix,
		objects: make(map[string]struct {
			data []byte
			mod  time.Time
		}),
		baseURL: baseURL,
	}
}

func (m *memoryObjectStore) Prefix() string { return m.prefix }

func (m *memoryObjectStore) Head(_ context.Context, key string) (*ObjectHead, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	obj, ok := m.objects[key]
	if !ok {
		return nil, nil
	}
	return &ObjectHead{SizeBytes: int64(len(obj.data)), LastModified: obj.mod}, nil
}

func (m *memoryObjectStore) List(_ context.Context, prefix string) ([]ObjectInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []ObjectInfo
	for k, v := range m.objects {
		if strings.HasPrefix(k, prefix) {
			out = append(out, ObjectInfo{Key: k, SizeBytes: int64(len(v.data)), LastModified: v.mod})
		}
	}
	return out, nil
}

func (m *memoryObjectStore) GetText(_ context.Context, key string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	obj, ok := m.objects[key]
	if !ok {
		return "", codesandbox.ErrNotFound
	}
	return string(obj.data), nil
}

func (m *memoryObjectStore) PutText(_ context.Context, key, body, _ string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objects[key] = struct {
		data []byte
		mod  time.Time
	}{data: []byte(body), mod: time.Now().UTC()}
	return nil
}

func (m *memoryObjectStore) PutStream(_ context.Context, key string, body io.Reader, _ int64, _ string) error {
	data, err := io.ReadAll(body)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objects[key] = struct {
		data []byte
		mod  time.Time
	}{data: data, mod: time.Now().UTC()}
	return nil
}

func (m *memoryObjectStore) Remove(_ context.Context, keys []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, k := range keys {
		delete(m.objects, k)
	}
	return nil
}

func (m *memoryObjectStore) PresignPut(_ context.Context, key string, _ time.Duration, _ string) (string, error) {
	return m.baseURL + "/put/" + key, nil
}

func (m *memoryObjectStore) PresignGet(_ context.Context, key string, _ time.Duration) (string, error) {
	return m.baseURL + "/get/" + key, nil
}

func TestFlyHostingIdleActionActivateAndLifecycle(t *testing.T) {
	const appName = "go-fly-proj-1"
	const machID = "11223344aabb"

	var mu sync.Mutex
	var stored machine
	var volumeCreated map[string]any
	var ipAllocated map[string]string
	var updateCount, startCount, stopCount int
	var lastUpdateBody map[string]any

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName:
			if stored.ID == "" {
				http.NotFound(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(app{Name: appName, Network: appName})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps":
			_ = json.NewEncoder(w).Encode(app{Name: appName, Network: appName})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/ip_assignments":
			_ = json.NewDecoder(r.Body).Decode(&ipAllocated)
			_ = json.NewEncoder(w).Encode(map[string]string{"ip": "203.0.113.10"})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/volumes":
			_ = json.NewEncoder(w).Encode([]flyVolume{})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/volumes":
			_ = json.NewDecoder(r.Body).Decode(&volumeCreated)
			_ = json.NewEncoder(w).Encode(flyVolume{ID: "vol_abc123", Name: "data_vol", Region: "ord", SizeGB: 4})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines":
			_ = json.NewDecoder(r.Body).Decode(&stored)
			stored.ID = machID
			stored.State = "started"
			stored.CreatedAt = "2026-12-10T00:00:00Z"
			_ = json.NewEncoder(w).Encode(stored)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID:
			_ = json.NewEncoder(w).Encode(stored)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID:
			updateCount++
			_ = json.NewDecoder(r.Body).Decode(&lastUpdateBody)
			if cfgMap, ok := lastUpdateBody["config"].(map[string]any); ok {
				rawCfg := make(map[string]json.RawMessage, len(cfgMap))
				for k, v := range cfgMap {
					b, _ := json.Marshal(v)
					rawCfg[k] = b
				}
				stored.Config = rawCfg
			}
			_ = json.NewEncoder(w).Encode(stored)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/stop":
			stopCount++
			stored.State = "stopped"
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/start":
			startCount++
			stored.State = "started"
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/wait":
			if st := r.URL.Query().Get("state"); st != "" {
				stored.State = st
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
		default:
			t.Errorf("unexpected Fly request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	provider, err := New(Config{
		Token:              "go-fixture-token",
		Organization:       "go-org",
		AppPrefix:          "go-fly",
		APIURL:             server.URL,
		Public:             true,
		Autostop:           codesandbox.IdleSuspend,
		AssignSharedIPv4:   true,
		PreviewURLTemplate: "https://{app}.preview.test/{machineId}:{port}",
	})
	if err != nil {
		t.Fatal(err)
	}
	if caps := provider.HostingCapabilities(); !caps.LongLived || !caps.Routable {
		t.Fatalf("unexpected HostingCapabilities: %+v", caps)
	}
	if provider.DefaultIdleAction() != codesandbox.IdleSuspend {
		t.Fatalf("expected DefaultIdleAction=suspend, got %q", provider.DefaultIdleAction())
	}

	ctx := context.Background()
	box, err := provider.Create(ctx, codesandbox.Create{
		ProjectID:       "proj-1",
		Region:          "ord",
		Image:           "registry.fly.io/custom:v2",
		IdleAction:      codesandbox.IdleStop,
		VolumeName:      "data-vol",
		VolumeMountPath: "/workspace",
		Resources:       codesandbox.ResourceLimits{CPU: 2, CPUKind: codesandbox.CPUKindPerformance, MemoryMB: 2048, DiskMB: 3500},
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if stored.Region != "ord" || ipAllocated["type"] != "shared_v4" {
		t.Fatalf("expected region=ord and shared_v4 ip, got region=%q ip=%+v", stored.Region, ipAllocated)
	}
	if volumeCreated["size_gb"] != float64(4) || volumeCreated["encrypted"] != true || volumeCreated["name"] != "data_vol" {
		t.Fatalf("unexpected volume request: %+v", volumeCreated)
	}
	if preview, err := box.PreviewURL(5173); err != nil || preview != "https://go-fly-proj-1.preview.test/11223344aabb:5173" {
		t.Fatalf("PreviewURLTemplate mismatch: (%q, %v)", preview, err)
	}

	// OnFileChange returns a safe no-op unsubscribe.
	watcher := box.(codesandbox.FileWatcher)
	unsub := watcher.OnFileChange(func(codesandbox.FileChangeEvent) {})
	unsub()

	// Stop -> SetIdleAction while parked must pass skip_launch: true.
	lc := box.(codesandbox.LifecycleController)
	if err := lc.Stop(ctx); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	idleCtrl := box.(codesandbox.IdleActionController)
	if err := idleCtrl.SetIdleAction(ctx, codesandbox.IdleStop); err != nil {
		t.Fatalf("no-op SetIdleAction failed: %v", err)
	}
	if updateCount != 0 {
		t.Fatalf("expected unchanged SetIdleAction to be a no-op, got %d updates", updateCount)
	}
	if err := idleCtrl.SetIdleAction(ctx, codesandbox.IdleSuspend); err != nil {
		t.Fatalf("SetIdleAction failed: %v", err)
	}
	if updateCount != 1 || lastUpdateBody["skip_launch"] != true {
		t.Fatalf("expected skip_launch=true for parked machine, got count=%d body=%+v", updateCount, lastUpdateBody)
	}

	// Activate updates init.exec & idle action and brings the Machine up to started.
	if err := provider.Activate(ctx, box.ID(), codesandbox.ActivateOptions{
		Command:    []string{"node", "server.js"},
		IdleAction: codesandbox.IdleOff,
	}); err != nil {
		t.Fatalf("Activate failed: %v", err)
	}
	if updateCount != 2 || stored.State != "started" {
		t.Fatalf("Activate did not update and start machine: updates=%d state=%q", updateCount, stored.State)
	}

	// Stopping and re-calling Activate with identical command/idleAction must skip POST update and wake via /start.
	if err := lc.Stop(ctx); err != nil {
		t.Fatalf("Stop before idempotent Activate failed: %v", err)
	}
	if err := provider.Activate(ctx, box.ID(), codesandbox.ActivateOptions{
		Command:    []string{"node", "server.js"},
		IdleAction: codesandbox.IdleOff,
	}); err != nil {
		t.Fatalf("idempotent Activate failed: %v", err)
	}
	if updateCount != 2 || startCount != 1 || stored.State != "started" {
		t.Fatalf("idempotent Activate expected no-op update + /start: updates=%d starts=%d state=%q", updateCount, startCount, stored.State)
	}

	// Shared-app mode refused when NODE_ENV=production.
	t.Setenv("NODE_ENV", "production")
	shared := false
	if _, err := New(Config{Token: "go-fixture", AppPerProject: &shared, SharedAppName: "shared-box"}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for shared-app mode in production, got %v", err)
	}
}

func TestFlycastPrivateRoutesAndSelfDeliveredEnvValidation(t *testing.T) {
	services, err := ParsePrivateServices("db-app:5432,cache-app:6379|6380")
	if err != nil || len(services) != 2 || !slices.Equal(services[1].Ports, []int{6379, 6380}) {
		t.Fatalf("ParsePrivateServices failed: (%+v, %v)", services, err)
	}
	merged := MergeEgressPorts([]int{443, 80}, services)
	if !slices.Equal(merged, []int{80, 443, 5432, 6379, 6380}) {
		t.Fatalf("MergeEgressPorts mismatch: %v", merged)
	}

	const appName = "go-fc-proj"
	const machID = "aabbccdd1122"
	var mu sync.Mutex
	var allocBodies []map[string]string
	var deletedIPs []string
	var createdEnv map[string]string
	var createdMeta map[string]string
	var appCreated bool

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName:
			if !appCreated {
				http.NotFound(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(app{Name: appName, Network: appName})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps":
			appCreated = true
			_ = json.NewEncoder(w).Encode(app{Name: appName, Network: appName})
		case r.Method == http.MethodDelete && r.URL.Path == "/v1/apps/"+appName:
			appCreated = false
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/db-app/ip_assignments":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if _, hasOrg := body["org_slug"]; hasOrg {
				t.Error("Flycast ip_assignments must NEVER include org_slug")
			}
			allocBodies = append(allocBodies, body)
			// Simulate 409 conflict on first call to test existing IP adoption.
			if len(allocBodies) == 1 {
				w.WriteHeader(http.StatusConflict)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"ip": "fdaa::10", "network": body["network"]})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/db-app/ip_assignments":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ips": []map[string]string{{"ip": "fdaa::10", "network": appName}},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/apps/db-app/ip_assignments/"):
			deletedIPs = append(deletedIPs, strings.TrimPrefix(r.URL.Path, "/v1/apps/db-app/ip_assignments/"))
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/network_policies":
			_ = json.NewEncoder(w).Encode([]networkPolicy{})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/network_policies":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines":
			var body struct {
				Config struct {
					Env      map[string]string `json:"env"`
					Metadata map[string]string `json:"metadata"`
				} `json:"config"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			createdEnv = body.Config.Env
			createdMeta = body.Config.Metadata
			_ = json.NewEncoder(w).Encode(machine{ID: machID, State: "started", Config: map[string]json.RawMessage{
				"metadata": mustJSON(body.Config.Metadata),
			}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID:
			_ = json.NewEncoder(w).Encode(machine{ID: machID, State: "started", Config: map[string]json.RawMessage{
				"metadata": mustJSON(createdMeta),
			}})
		case r.Method == http.MethodDelete && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID:
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected Flycast call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	provider, err := New(Config{
		Token:           "go-fixture-token",
		Organization:    "go-org",
		AppPrefix:       "go-fc",
		APIURL:          server.URL,
		PrivateServices: []PrivateServiceConfig{{App: "db-app", Ports: []int{5432}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	// Mismatched SelfDeliveredEnv .flycast port must fail & release allocated route.
	if _, err := provider.Create(ctx, codesandbox.Create{
		ProjectID:        "proj",
		SelfDeliveredEnv: map[string]string{"DATABASE_URL": "postgres://db-app.flycast:9999/app"},
	}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for mismatched .flycast port, got %v", err)
	}
	if len(deletedIPs) != 1 {
		t.Fatalf("expected rollback to release private route, got deletedIPs=%v", deletedIPs)
	}

	// Valid SelfDeliveredEnv succeeds and is NEVER persisted on Machine config.env.
	box, err := provider.Create(ctx, codesandbox.Create{
		ProjectID:        "proj",
		Env:              map[string]string{"PUBLIC_FLAG": "1"},
		SelfDeliveredEnv: map[string]string{"DATABASE_URL": "postgres://db-app.flycast:5432/app"},
	})
	if err != nil {
		t.Fatalf("Create with Flycast route failed: %v", err)
	}
	if _, leaked := createdEnv["DATABASE_URL"]; leaked {
		t.Fatal("SelfDeliveredEnv leaked into Machine config.env")
	}
	if createdEnv["PUBLIC_FLAG"] != "1" {
		t.Fatalf("expected PUBLIC_FLAG in env, got %+v", createdEnv)
	}
	if err := provider.Destroy(ctx, box.ID()); err != nil {
		t.Fatalf("Destroy failed: %v", err)
	}
	if len(deletedIPs) != 2 {
		t.Fatalf("expected Destroy to release private route, got deletedIPs=%v", deletedIPs)
	}
}

func TestFlyEgressPolicyReconcileAndVerifyEgress(t *testing.T) {
	if ports, err := ParseEgressAllowedPorts("443, 80, 443"); err != nil || !slices.Equal(ports, []int{80, 443}) {
		t.Fatalf("ParseEgressAllowedPorts failed: (%v, %v)", ports, err)
	}
	if targets, err := ParseEgressProbeTargets("1.1.1.1:443,[2606:4700:4700::1111]:443"); err != nil || len(targets) != 2 {
		t.Fatalf("ParseEgressProbeTargets failed: (%+v, %v)", targets, err)
	}
	if _, err := ParseEgressProbeTargets("example.com:443"); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for hostname probe target, got %v", err)
	}
	if VerdictForProbeExit(0) != codesandbox.EgressFiltered || VerdictForProbeExit(9) != codesandbox.EgressOpen || VerdictForProbeExit(2) != codesandbox.EgressInconclusive {
		t.Fatal("VerdictForProbeExit mapping mismatch")
	}
	if !strings.Contains(DescribePublicReach([]int{443}, 443), "permitted") || !strings.Contains(DescribePublicReach([]int{443}, 80), "blocked") {
		t.Fatal("DescribePublicReach mismatch")
	}

	runProbe := func(t *testing.T, probeExit int, driftPorts []int, wantState codesandbox.EgressState) {
		t.Helper()
		var mu sync.Mutex
		var createdApp string
		var deletedApp string
		var appliedPolicy map[string]any
		const machID = "deadbeef1234"

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/apps/") && strings.Count(r.URL.Path, "/") == 3:
				appName := strings.TrimPrefix(r.URL.Path, "/v1/apps/")
				if appName != createdApp {
					http.NotFound(w, r)
					return
				}
				_ = json.NewEncoder(w).Encode(app{Name: appName, Network: appName})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/apps":
				var body map[string]string
				_ = json.NewDecoder(r.Body).Decode(&body)
				createdApp = body["name"]
				_ = json.NewEncoder(w).Encode(app{Name: createdApp, Network: createdApp})
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/apps/") && strings.Count(r.URL.Path, "/") == 3:
				deletedApp = strings.TrimPrefix(r.URL.Path, "/v1/apps/")
				w.WriteHeader(http.StatusNoContent)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/network_policies"):
				if strings.HasSuffix(r.URL.Path, "/") {
					t.Error("network_policies must not have trailing slash")
				}
				_ = json.NewDecoder(r.Body).Decode(&appliedPolicy)
				w.WriteHeader(http.StatusOK)
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/network_policies"):
				if appliedPolicy == nil {
					_ = json.NewEncoder(w).Encode([]networkPolicy{})
					return
				}
				ports := []networkPolicyPort{{Protocol: "tcp", Port: 443}}
				for _, extra := range driftPorts {
					ports = append(ports, networkPolicyPort{Protocol: "tcp", Port: extra})
				}
				_ = json.NewEncoder(w).Encode([]networkPolicy{{
					ID:    "pol-1",
					Name:  defaultEgressPolicyName,
					Rules: []networkPolicyRule{{Action: "allow", Ports: ports}},
				}})
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/machines"):
				var req struct {
					Config map[string]json.RawMessage `json:"config"`
				}
				_ = json.NewDecoder(r.Body).Decode(&req)
				_ = json.NewEncoder(w).Encode(machine{ID: machID, State: "started", Config: req.Config})
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/machines/"+machID):
				proj := strings.TrimPrefix(createdApp, "go-eg-")
				_ = json.NewEncoder(w).Encode(machine{ID: machID, State: "started", Config: map[string]json.RawMessage{
					"metadata": mustJSON(map[string]string{metadataPrefix + "managed": "true", metadataPrefix + "projectId": proj}),
				}})
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/machines/"+machID+"/exec"):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": probeExit, "stdout": "", "stderr": ""})
			case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/machines/"+machID):
				w.WriteHeader(http.StatusNoContent)
			default:
				t.Errorf("unexpected egress call %s %s", r.Method, r.URL.Path)
				w.WriteHeader(http.StatusBadRequest)
			}
		}))
		t.Cleanup(server.Close)

		provider, err := New(Config{
			Token:              "go-fixture-token",
			Organization:       "go-org",
			AppPrefix:          "go-eg",
			APIURL:             server.URL,
			EgressAllowedPorts: []int{443},
			EgressProbeTargets: "1.1.1.1:443",
		})
		if err != nil {
			t.Fatal(err)
		}
		verdict, err := provider.VerifyEgress(context.Background())
		if err != nil {
			t.Fatalf("VerifyEgress error: %v", err)
		}
		if verdict.State != wantState {
			t.Fatalf("VerifyEgress verdict=%+v, want %q", verdict, wantState)
		}
		if deletedApp == "" || deletedApp != createdApp {
			t.Fatalf("probe app was not cleaned up: created=%q deleted=%q", createdApp, deletedApp)
		}
	}

	// Note: probe app uses projectId "egress-probe-<id>" which hashes under appFor,
	// so use a stub that matches the actual projectId written in metadata.
	t.Run("no-policy-configured-is-open", func(t *testing.T) {
		p, err := New(Config{Token: "go-fixture-token", Organization: "go-org", AppPrefix: "go-eg", APIURL: "https://api.machines.dev"})
		if err != nil {
			t.Fatal(err)
		}
		v, err := p.VerifyEgress(context.Background())
		if err != nil || v.State != codesandbox.EgressOpen {
			t.Fatalf("expected EgressOpen without policy, got (%+v, %v)", v, err)
		}
	})
	t.Run("filtered", func(t *testing.T) { runProbe(t, 0, nil, codesandbox.EgressFiltered) })
	t.Run("open-probe-exit", func(t *testing.T) { runProbe(t, 9, nil, codesandbox.EgressOpen) })
	t.Run("drift-detected-as-open", func(t *testing.T) { runProbe(t, 0, []int{8080}, codesandbox.EgressOpen) })
	t.Run("reconcile-egress-policy", func(t *testing.T) {
		var postedID string
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.Method == http.MethodGet {
				_ = json.NewEncoder(w).Encode([]networkPolicy{{ID: "pol-existing", Name: defaultEgressPolicyName}})
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			postedID, _ = body["id"].(string)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(server.Close)
		p, err := New(Config{Token: "go-fixture", Organization: "go-org", AppPrefix: "go-rec", APIURL: server.URL, EgressAllowedPorts: []int{443}})
		if err != nil {
			t.Fatal(err)
		}
		if err := p.ReconcileEgressPolicy(context.Background(), "go-rec-app1", "iad"); err != nil {
			t.Fatalf("ReconcileEgressPolicy failed: %v", err)
		}
		if postedID != "pol-existing" {
			t.Fatalf("ReconcileEgressPolicy did not reuse existing policy id: got %q", postedID)
		}
	})
}

func TestFlyExecRejectionRetrySpillAndDetached(t *testing.T) {
	const appName = "go-ex-proj"
	const machID = "cafe12345678"
	var mu sync.Mutex
	var execCalls int
	var spilled bytes.Buffer
	var detachedPolls int
	var failFirst412 atomic.Bool
	failFirst412.Store(true)
	var returnRejection atomic.Bool

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID:
			_ = json.NewEncoder(w).Encode(machine{
				ID: machID, State: "started",
				Config: map[string]json.RawMessage{
					"metadata": mustJSON(map[string]string{metadataPrefix + "managed": "true", metadataPrefix + "projectId": "proj"}),
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/exec":
			execCalls++
			if failFirst412.CompareAndSwap(true, false) {
				w.WriteHeader(http.StatusPreconditionFailed)
				_, _ = io.WriteString(w, `{"error":"exec request failed"}`)
				return
			}
			var body struct {
				Command []string `json:"command"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			joined := strings.Join(body.Command, " ")
			if returnRejection.Load() {
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "Rejection([Timeout])", "stderr": ""})
				return
			}
			switch {
			case strings.Contains(joined, "base64 -d >> '/tmp/.mol-exec/"):
				// Capture spilled script chunks.
				start := strings.Index(joined, "printf %s '")
				if start >= 0 {
					rest := joined[start+len("printf %s '"):]
					end := strings.Index(rest, "'")
					if end > 0 {
						chunk, _ := base64.StdEncoding.DecodeString(rest[:end])
						spilled.Write(chunk)
					}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": ""})
			case strings.Contains(joined, "nohup /bin/sh"):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "mol-exec-launched\n"})
			case strings.Contains(joined, "printf 'DONE:'"):
				detachedPolls++
				if detachedPolls == 1 {
					_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "RUN"})
				} else {
					_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "DONE:0\n"})
				}
			case strings.Contains(joined, "wc -c < "):
				if strings.Contains(joined, ".out") {
					_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "11\n"})
				} else {
					_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "0\n"})
				}
			case strings.Contains(joined, "dd if="):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": base64.StdEncoding.EncodeToString([]byte("detached-ok"))})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "ok"})
			}
		default:
			t.Errorf("unexpected exec call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	provider, err := New(Config{Token: "go-fixture-token", Organization: "go-org", AppPrefix: "go-ex", APIURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	box := &sandbox{provider: provider, app: appName, machine: machID}
	ctx := context.Background()

	// 1) Transient 412 retries and succeeds.
	res, err := box.Exec(ctx, "echo hi", codesandbox.ExecOptions{Timeout: 10 * time.Second})
	if err != nil || res.ExitCode != 0 || res.Stdout != "ok" {
		t.Fatalf("transient 412 retry failed: (%+v, %v)", res, err)
	}

	// 2) Rejection([ in output yields indeterminate exit code -1.
	returnRejection.Store(true)
	res, err = box.Exec(ctx, "echo hi", codesandbox.ExecOptions{Timeout: 10 * time.Second})
	if err != nil || res.ExitCode != -1 {
		t.Fatalf("expected ExitCode=-1 on Rejection([, got (%+v, %v)", res, err)
	}
	returnRejection.Store(false)

	// 3) Large script (> 12KB) spills to /tmp/.mol-exec via chunked base64.
	largeCmd := "echo " + strings.Repeat("x", 15000)
	res, err = box.Exec(ctx, largeCmd, codesandbox.ExecOptions{Timeout: 20 * time.Second})
	if err != nil || res.ExitCode != 0 || spilled.String() != largeCmd {
		t.Fatalf("large script spill mismatch: err=%v len=%d want=%d", err, spilled.Len(), len(largeCmd))
	}

	// 4) Detached exec (> 55s timeout) polls .rc and collects spooled output.
	res, err = box.Exec(ctx, "npm run build", codesandbox.ExecOptions{Timeout: 90 * time.Second})
	if err != nil || res.ExitCode != 0 || res.Stdout != "detached-ok" {
		t.Fatalf("detached exec failed: (%+v, %v)", res, err)
	}
}

func TestFlyTemplatesObjectStoreAndRestore(t *testing.T) {
	const appName = "go-tp-proj"
	const machID = "f00d12345678"
	store := newMemoryObjectStore("fly/", "https://store.example.test")

	var mu sync.Mutex
	var restoreExecuted bool
	var appCreated bool
	var machineState = "stopped"

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName:
			if !appCreated {
				http.NotFound(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(app{Name: appName, Network: appName})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps":
			appCreated = true
			_ = json.NewEncoder(w).Encode(app{Name: appName, Network: appName})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines":
			machineState = "started"
			_ = json.NewEncoder(w).Encode(machine{
				ID: machID, State: "started",
				Config: map[string]json.RawMessage{
					"metadata": mustJSON(map[string]string{metadataPrefix + "managed": "true", metadataPrefix + "projectId": "proj"}),
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID:
			_ = json.NewEncoder(w).Encode(machine{
				ID: machID, State: machineState,
				Config: map[string]json.RawMessage{
					"metadata": mustJSON(map[string]string{metadataPrefix + "managed": "true", metadataPrefix + "projectId": "proj"}),
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/start":
			machineState = "started"
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/wait":
			machineState = "started"
			_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/exec":
			var body struct {
				Command []string `json:"command"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			joined := strings.Join(body.Command, " ")
			if strings.Contains(joined, "base64 -d >> '/tmp/.mol-exec/") {
				start := strings.Index(joined, "printf %s '")
				if start >= 0 {
					rest := joined[start+len("printf %s '"):]
					end := strings.Index(rest, "'")
					if end > 0 {
						chunk, _ := base64.StdEncoding.DecodeString(rest[:end])
						s := string(chunk)
						if strings.Contains(s, "--upload-file") {
							_ = store.PutText(context.Background(), "fly/templates/tpl-node-1/archive.tar.gz", "fake-gzip-tar", "application/gzip")
						}
						if strings.Contains(s, "exit 91") {
							restoreExecuted = true
						}
					}
				}
			}
			switch {
			case strings.Contains(joined, "nohup /bin/sh"):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "mol-exec-launched\n"})
			case strings.Contains(joined, "printf 'DONE:'"):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "DONE:0\n"})
			case strings.Contains(joined, "wc -c < "):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "0\n"})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": ""})
			}
		default:
			t.Errorf("unexpected template call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	provider, err := New(Config{
		Token:         "go-fixture-token",
		Organization:  "go-org",
		AppPrefix:     "go-tp",
		APIURL:        server.URL,
		TemplateStore: store,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// Empty capturePaths must be rejected.
	if _, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{
		SandboxID: appName + ":" + machID, TemplateID: "tpl-node-1",
	}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for empty capturePaths, got %v", err)
	}

	// CommitTemplate wakes stopped machine, captures, verifies Head, writes manifest.
	tpl, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{
		SandboxID:    appName + ":" + machID,
		TemplateID:   "tpl-node-1",
		CapturePaths: []string{"/workspace/app"},
		Label:        "Node starter",
	})
	if err != nil {
		t.Fatalf("CommitTemplate failed: %v", err)
	}
	if tpl.ID != "tpl-node-1" || tpl.Label != "Node starter" || tpl.SizeBytes == nil || *tpl.SizeBytes != int64(len("fake-gzip-tar")) {
		t.Fatalf("unexpected template: %+v", tpl)
	}

	// ListTemplates filters by prefix.
	list, err := provider.ListTemplates(ctx, "tpl-node")
	if err != nil || len(list) != 1 || list[0].ID != "tpl-node-1" {
		t.Fatalf("ListTemplates failed: (%+v, %v)", list, err)
	}

	// Live restore lease blocks RemoveTemplate.
	lease, err := provider.acquireRestoreLease(ctx, store, "tpl-node-1", "lease-1")
	if err != nil {
		t.Fatal(err)
	}
	if err := provider.RemoveTemplate(ctx, "tpl-node-1"); !errors.Is(err, codesandbox.ErrTemplateInUse) {
		t.Fatalf("expected ErrTemplateInUse while lease active, got %v", err)
	}
	provider.releaseRestoreLease(ctx, store, lease)

	// Missing template fails BEFORE provisioning app/machine.
	if _, err := provider.Create(ctx, codesandbox.Create{ProjectID: "proj", Template: "no-such-tpl"}); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing template, got %v", err)
	}
	if appCreated {
		t.Fatal("missing template provisioned Fly app before failing")
	}

	// Create with valid template restores archive and releases restore lease.
	if _, err := provider.Create(ctx, codesandbox.Create{ProjectID: "proj", Template: "tpl-node-1"}); err != nil {
		t.Fatalf("Create with template failed: %v", err)
	}
	if !restoreExecuted {
		t.Fatal("Create did not execute template restore")
	}
	if err := provider.RemoveTemplate(ctx, "tpl-node-1"); err != nil {
		t.Fatalf("RemoveTemplate after restore lease release failed: %v", err)
	}

	// Exercise NewS3ObjectStore presigning + HTTP round-trip against an httptest S3 stub.
	s3Stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			w.WriteHeader(http.StatusOK)
		case http.MethodHead:
			w.Header().Set("Content-Length", "5")
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			_, _ = io.WriteString(w, "hello")
		case http.MethodPost:
			w.Header().Set("Content-Type", "application/xml")
			_, _ = io.WriteString(w, `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>`)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	t.Cleanup(s3Stub.Close)
	s3Store, err := NewS3ObjectStore(S3ObjectStoreConfig{
		Bucket:          "mol-tpl-bucket",
		Endpoint:        s3Stub.URL,
		Region:          "us-east-1",
		AccessKeyID:     "test-access-key",
		SecretAccessKey: "test-secret-value",
		Prefix:          "fly-tpl",
		ForcePathStyle:  true,
		HTTPClient:      s3Stub.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3ObjectStore failed: %v", err)
	}
	if s3Store.Prefix() != "fly-tpl/" {
		t.Fatalf("unexpected s3 prefix: %q", s3Store.Prefix())
	}
	if err := s3Store.PutText(ctx, "fly-tpl/k", "hello", "text/plain"); err != nil {
		t.Fatalf("s3 PutText: %v", err)
	}
	if head, err := s3Store.Head(ctx, "fly-tpl/k"); err != nil || head == nil || head.SizeBytes != 5 {
		t.Fatalf("s3 Head: (%+v, %v)", head, err)
	}
	if text, err := s3Store.GetText(ctx, "fly-tpl/k"); err != nil || text != "hello" {
		t.Fatalf("s3 GetText: (%q, %v)", text, err)
	}
	if putURL, err := s3Store.PresignPut(ctx, "fly-tpl/k", time.Minute, "application/gzip"); err != nil || !strings.Contains(putURL, "X-Amz-Signature") {
		t.Fatalf("s3 PresignPut: (%q, %v)", putURL, err)
	}
	if getURL, err := s3Store.PresignGet(ctx, "fly-tpl/k", time.Minute); err != nil || !strings.Contains(getURL, "X-Amz-Signature") {
		t.Fatalf("s3 PresignGet: (%q, %v)", getURL, err)
	}
	if err := s3Store.Remove(ctx, []string{"fly-tpl/k"}); err != nil {
		t.Fatalf("s3 Remove: %v", err)
	}
}

type fakeSignedSource struct {
	codesandbox.Sandbox
	url       string
	expiresAt time.Time
	closed    atomic.Bool
}

type fakeLease struct {
	url       string
	expiresAt time.Time
	closed    *atomic.Bool
}

func (l fakeLease) ReadURL() string      { return l.url }
func (l fakeLease) ExpiresAt() time.Time { return l.expiresAt }
func (l fakeLease) Close() error {
	l.closed.Store(true)
	return nil
}

func (s *fakeSignedSource) ExportArchive(context.Context, string, codesandbox.SignedArchiveOptions) (codesandbox.ArchiveReadLease, error) {
	return fakeLease{url: s.url, expiresAt: s.expiresAt, closed: &s.closed}, nil
}

type memoryJournal struct {
	mu      sync.Mutex
	records map[string]CreateAttemptRecord
}

func (j *memoryJournal) Record(_ context.Context, a CreateAttemptRecord) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.records == nil {
		j.records = make(map[string]CreateAttemptRecord)
	}
	j.records[a.AttemptID] = a
	return nil
}
func (j *memoryJournal) Update(ctx context.Context, a CreateAttemptRecord) error {
	return j.Record(ctx, a)
}
func (j *memoryJournal) Clear(_ context.Context, id string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	delete(j.records, id)
	return nil
}
func (j *memoryJournal) List(_ context.Context) ([]CreateAttemptRecord, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	out := make([]CreateAttemptRecord, 0, len(j.records))
	for _, v := range j.records {
		out = append(out, v)
	}
	return out, nil
}

func TestFlyArchiveImportDirectTransferAndJournal(t *testing.T) {
	const appName = "go-im-proj"
	const machID = "beef12345678"
	var mu sync.Mutex
	var execExitCode int
	var execStdout string
	var importSeen atomic.Bool
	var destroyedApps []string

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID:
			_ = json.NewEncoder(w).Encode(machine{
				ID: machID, State: "started",
				Config: map[string]json.RawMessage{
					"metadata": mustJSON(map[string]string{metadataPrefix + "managed": "true", metadataPrefix + "projectId": "proj"}),
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/apps/"+appName+"/machines/"+machID+"/exec":
			var body struct {
				Command []string `json:"command"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			joined := strings.Join(body.Command, " ")
			if strings.Contains(joined, "tar -xzf") {
				importSeen.Store(true)
			}
			if strings.Contains(joined, "base64 -d >> '/tmp/.mol-exec/") {
				start := strings.Index(joined, "printf %s '")
				if start >= 0 {
					rest := joined[start+len("printf %s '"):]
					end := strings.Index(rest, "'")
					if end > 0 {
						chunk, _ := base64.StdEncoding.DecodeString(rest[:end])
						if strings.Contains(string(chunk), "tar -xzf") {
							importSeen.Store(true)
						}
					}
				}
			}
			switch {
			case strings.Contains(joined, "nohup /bin/sh"):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "mol-exec-launched\n"})
			case strings.Contains(joined, "printf 'DONE:'"):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "DONE:" + strconv.Itoa(execExitCode) + "\n"})
			case strings.Contains(joined, "wc -c < "):
				if strings.Contains(joined, ".out") {
					_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": strconv.Itoa(len(execStdout)) + "\n"})
				} else {
					_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": "0\n"})
				}
			case strings.Contains(joined, "dd if="):
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": base64.StdEncoding.EncodeToString([]byte(execStdout))})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"exit_code": 0, "stdout": ""})
			}
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/apps/") && strings.Count(r.URL.Path, "/") == 3:
			destroyedApps = append(destroyedApps, strings.TrimPrefix(r.URL.Path, "/v1/apps/"))
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/machines/"):
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected import/journal call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	// Build a valid tiny tar archive.
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	content := []byte("hello world")
	_ = tw.WriteHeader(&tar.Header{Name: "hello.txt", Mode: 0644, Size: int64(len(content))})
	_, _ = tw.Write(content)
	_ = tw.Close()

	// 1) ImportFiles over exec fallback (no store).
	providerNoStore, err := New(Config{Token: "go-fixture", Organization: "go-org", AppPrefix: "go-im", APIURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	boxNoStore := &sandbox{provider: providerNoStore, app: appName, machine: machID}
	if err := boxNoStore.ImportFiles(context.Background(), "/workspace", bytes.NewReader(tarBuf.Bytes()), codesandbox.ArchiveOptions{}); err != nil {
		t.Fatalf("ImportFiles exec fallback failed: %v", err)
	}
	if !importSeen.Load() {
		t.Fatal("ImportFiles did not extract archive")
	}

	// 2) ImportFilesFrom direct transfer with store staging & lease cleanup.
	signedServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/archive.tgz", http.StatusFound)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len("archive-bytes")))
		_, _ = io.WriteString(w, "archive-bytes")
	}))
	t.Cleanup(signedServer.Close)

	store := newMemoryObjectStore("imp/", "https://store.example.test")
	journal := &memoryJournal{}
	provider, err := New(Config{
		Token:                "go-fixture",
		Organization:         "go-org",
		AppPrefix:            "go-im",
		APIURL:               server.URL,
		TemplateStore:        store,
		CreateAttemptJournal: journal,
	})
	if err != nil {
		t.Fatal(err)
	}
	box := &sandbox{provider: provider, app: appName, machine: machID}

	// Happy path direct transfer.
	src := &fakeSignedSource{url: signedServer.URL + "/archive.tgz?sig=secret-marker", expiresAt: time.Now().Add(time.Minute)}
	mu.Lock()
	execExitCode = 0
	execStdout = extractingMarker + "\n"
	mu.Unlock()
	used, err := box.ImportFilesFrom(context.Background(), "/workspace", src, "/workspace", codesandbox.DirectTransferOptions{})
	if err != nil || !used || !src.closed.Load() {
		t.Fatalf("ImportFilesFrom happy path failed: used=%v err=%v closed=%v", used, err, src.closed.Load())
	}

	// Pre-touch exit 75 returns (false, nil) for clean fallback.
	srcPreTouch := &fakeSignedSource{url: signedServer.URL + "/archive.tgz", expiresAt: time.Now().Add(time.Minute)}
	mu.Lock()
	execExitCode = directImportExitFetchFail
	execStdout = ""
	mu.Unlock()
	used, err = box.ImportFilesFrom(context.Background(), "/workspace", srcPreTouch, "/workspace", codesandbox.DirectTransferOptions{})
	if err != nil || used || !srcPreTouch.closed.Load() {
		t.Fatalf("expected (false, nil) on pre-touch exit 75, got used=%v err=%v", used, err)
	}

	// Post-touch failure returns error WITHOUT leaking signed URL.
	srcPostTouch := &fakeSignedSource{url: signedServer.URL + "/archive.tgz?sig=do-not-leak", expiresAt: time.Now().Add(time.Minute)}
	mu.Lock()
	execExitCode = 1
	execStdout = extractingMarker + "\n"
	mu.Unlock()
	used, err = box.ImportFilesFrom(context.Background(), "/workspace", srcPostTouch, "/workspace", codesandbox.DirectTransferOptions{})
	if err == nil || used || strings.Contains(err.Error(), "do-not-leak") {
		t.Fatalf("expected redacted post-touch error, got used=%v err=%v", used, err)
	}

	// Expired lease rejected before transfer.
	srcExpired := &fakeSignedSource{url: signedServer.URL + "/archive.tgz", expiresAt: time.Now().Add(-time.Minute)}
	if _, err := box.ImportFilesFrom(context.Background(), "/workspace", srcExpired, "/workspace", codesandbox.DirectTransferOptions{}); !errors.Is(err, codesandbox.ErrOutput) {
		t.Fatalf("expected ErrOutput for expired lease, got %v", err)
	}

	// ReconcileCreateAttempts tears down stale attempt and preserves fresh one.
	_ = journal.Record(context.Background(), CreateAttemptRecord{
		AttemptID: "old-attempt", AppName: "go-im-stale", MachineID: machID, AppOwned: true,
		StartedAt: time.Now().UTC().Add(-time.Hour),
	})
	_ = journal.Record(context.Background(), CreateAttemptRecord{
		AttemptID: "fresh-attempt", AppName: "go-im-fresh", AppOwned: true,
		StartedAt: time.Now().UTC(),
	})
	cleaned, err := provider.ReconcileCreateAttempts(context.Background(), 10*time.Minute)
	if err != nil || cleaned != 1 || !slices.Equal(destroyedApps, []string{"go-im-stale"}) {
		t.Fatalf("ReconcileCreateAttempts mismatch: cleaned=%d err=%v destroyed=%v", cleaned, err, destroyedApps)
	}
	remaining, _ := journal.List(context.Background())
	if len(remaining) != 1 || remaining[0].AttemptID != "fresh-attempt" {
		t.Fatalf("expected only fresh-attempt to remain, got %+v", remaining)
	}
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}
