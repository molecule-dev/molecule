package flyio

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestMachineStartHistoryUsesItsEarliestRecordedStart(t *testing.T) {
	const raw = `{
		"events": [
			{"type":"start","timestamp":1765184403000},
			{"type":"stop","timestamp":1765184400000},
			{"type":"start","timestamp":"1765184400001"},
			{"type":"start","timestamp":null},
			{"type":"start","timestamp":1765184402000}
		]
	}`
	var item machine
	if err := json.Unmarshal([]byte(raw), &item); err != nil {
		t.Fatal(err)
	}
	if started := firstStartedAt(item.Events); !started.Equal(time.UnixMilli(1765184402000)) {
		t.Fatal("Fly lifecycle inspection did not select the earliest numeric start event")
	}
	if started := firstStartedAt(nil); !started.IsZero() {
		t.Fatal("Fly lifecycle inspection invented an unrecorded start")
	}
}

func TestFlyMachinesScopedLifecycleAndFileProtocol(t *testing.T) {
	const project = "go-project"
	const appName = "go-bond-go-project"
	const machineName = "abcd12345678"
	const endpoint = "/v1/apps/" + appName
	const machineEndpoint = endpoint + "/machines/" + machineName
	const fileName = "/workspace/go-file.bin"
	const stagedName = "/workspace/.go-fly-write-12345678"
	fixture := bytes.Repeat([]byte{0, 0xff, 0x0a}, 2500)
	var mutex sync.Mutex
	var created machine
	var stage, stored []byte
	var createdApp, stagePresent bool
	var creates, deletes, waits, executions int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mutex.Lock()
		defer mutex.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer go-fixture-token" {
			t.Error("Fly Machines request missing scoped authentication")
		}
		reply := func(value any) { _ = json.NewEncoder(w).Encode(value) }
		switch r.Method + " " + r.URL.Path {
		case "GET " + endpoint:
			if !createdApp {
				http.NotFound(w, r)
				return
			}
			reply(app{Name: appName, Network: appName})
		case "POST /v1/apps":
			var input map[string]string
			if json.NewDecoder(r.Body).Decode(&input) != nil || input["network"] != appName || input["name"] != appName || input["org_slug"] != "go-fixture-org" {
				t.Error("created sandbox app is not on a project network")
			}
			createdApp = true
			reply(app{Name: appName, Network: appName})
		case "GET /v1/apps":
			if r.URL.Query().Get("org_slug") != "go-fixture-org" {
				t.Error("organization scope missing from list")
			}
			if r.URL.Query().Get("cursor") == "" {
				reply(map[string]any{"apps": []app{{Name: "go-excluded"}}, "next_cursor": "go-cursor+1"})
			} else {
				if r.URL.Query().Get("cursor") != "go-cursor+1" {
					t.Error("pagination cursor changed")
				}
				reply(map[string]any{"apps": []app{{Name: appName}, {Name: "outside-scope"}}})
			}
		case "POST " + endpoint + "/machines":
			if json.NewDecoder(r.Body).Decode(&created) != nil || !strings.HasPrefix(created.Name, "go-") || created.Region != "iad" || created.Config["services"] != nil {
				t.Error("sandbox create did not use the private defaults")
			}
			var initial struct{ Exec []string }
			var restart struct{ Policy string }
			if json.Unmarshal(created.Config["init"], &initial) != nil || json.Unmarshal(created.Config["restart"], &restart) != nil ||
				!slices.Equal(initial.Exec, []string{"/bin/sleep", "120"}) || restart.Policy != "on-failure" {
				t.Error("Fly startup did not preserve the argv and restart settings")
			}
			created.ID, created.State, created.CreatedAt = machineName, "created", "2026-12-08T09:00:00Z"
			creates++
			reply(created)
		case "GET " + endpoint + "/machines":
			if created.ID == "" {
				reply([]machine{})
				return
			}
			reply([]machine{created, {ID: "abcdef99", State: "started"}})
		case "GET " + machineEndpoint:
			if created.ID == "" {
				http.NotFound(w, r)
				return
			}
			reply(created)
		case "GET " + endpoint + "/machines/abcdef99":
			reply(machine{ID: "abcdef99", State: "started"})
		case "GET " + machineEndpoint + "/wait":
			waits++
			if state := r.URL.Query().Get("state"); state == "started" || state == "suspended" {
				created.State = state
			} else {
				t.Error("unexpected machine wait target")
			}
			reply(map[string]string{"status": "ready"})
		case "POST " + machineEndpoint + "/suspend":
			created.State = "suspending"
			w.WriteHeader(http.StatusNoContent)
		case "POST " + machineEndpoint + "/start":
			created.State = "starting"
			w.WriteHeader(http.StatusNoContent)
		case "POST " + machineEndpoint + "/exec":
			executions++
			var input struct {
				Arguments []string `json:"command"`
				Timeout   int      `json:"timeout"`
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Timeout != 30 || len(input.Arguments) < 5 || input.Arguments[0] != "/bin/sh" {
				t.Error("invalid Fly exec body")
				http.Error(w, "invalid exec", http.StatusBadRequest)
				return
			}
			var stdout string
			code := 0
			switch script := input.Arguments[2]; {
			case input.Arguments[3] == "molecule-fly-exec":
				if !slices.Contains(input.Arguments, "GREETING=Go World") || input.Arguments[len(input.Arguments)-1] != `printf '%s' "$GREETING"` {
					t.Error("exec command or environment was not sent as separate argv")
				}
				stdout = "Go World"
			case strings.Contains(script, "mktemp"):
				if input.Arguments[4] != fileName {
					t.Error("wrong path for staging")
				}
				stagePresent = true
				stdout = stagedName + "\n"
			case strings.Contains(script, "base64 -d >>"):
				if input.Arguments[4] != stagedName || !stagePresent {
					t.Error("write did not target its private temporary path")
				}
				data, err := base64.StdEncoding.Strict().DecodeString(input.Arguments[5])
				if err != nil || len(data) > 6000 {
					t.Error("invalid binary write chunk")
				}
				stage = append(stage, data...)
			case strings.Contains(script, "mv -T"):
				if input.Arguments[4] != fileName || input.Arguments[5] != stagedName || !stagePresent {
					t.Error("write did not move the staged content atomically")
				}
				stored, stage, stagePresent = stage, nil, false
			case strings.Contains(script, "wc -c"):
				if stored == nil {
					code = 44
				} else {
					stdout = "7500\n" + base64.StdEncoding.EncodeToString(stored) + "\n"
				}
			case strings.Contains(script, "find "):
				stdout = "go-file.bin\x00f\x007500\x00go-subdir\x00d\x000\x00"
			case strings.Contains(script, "rm -f"):
				if input.Arguments[4] == fileName {
					stored = nil
				} else if input.Arguments[4] != stagedName {
					t.Error("unexpected file cleanup target")
				}
			default:
				t.Error("unrecognized Fly file script")
			}
			reply(map[string]any{"exit_code": code, "stdout": stdout})
		case "DELETE " + machineEndpoint:
			if r.URL.Query().Get("force") != "true" {
				t.Error("delete query is missing force")
			}
			deletes++
			created.State = "destroyed"
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected fixture API call %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	provider, err := New(Config{Token: "go-fixture-token", Organization: "go-fixture-org", AppPrefix: "go-bond", APIURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	sandbox, err := provider.Create(ctx, codesandbox.Create{ProjectID: project, Labels: map[string]string{"owner": "go-owner", metadataPrefix + "managed": "false"},
		Lifetime: time.Hour, Command: []string{"/bin/sleep", "120"}, RestartPolicy: codesandbox.RestartOnFailure})
	if err != nil || sandbox.ID() != appName+":"+machineName {
		t.Fatalf("machine creation: %v", err)
	}
	if preview, err := sandbox.PreviewURL(5173); err != nil || preview != "http://"+machineName+".vm."+appName+".internal:5173" {
		t.Fatalf("unscoped preview: %v", err)
	}
	row, err := provider.Describe(ctx, sandbox.ID())
	if err != nil || row.Status != codesandbox.Running || row.Labels["owner"] != "go-owner" || row.ProjectID != project || row.EndsAt.IsZero() {
		t.Fatalf("private machine description: %v", err)
	}
	if rows, err := provider.List(ctx, codesandbox.Query{Statuses: []codesandbox.Status{codesandbox.Running},
		Labels: map[string]string{"owner": "go-owner"}}); err != nil || len(rows) != 1 || rows[0].ID != sandbox.ID() {
		t.Fatalf("machine listing: %v", err)
	}
	if unrelated, err := provider.Get(ctx, appName+":abcdef99"); unrelated != nil || !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatalf("unmanaged machine appeared: %v", err)
	}
	for _, sample := range []struct {
		state string
		want  codesandbox.Status
	}{
		{"starting", codesandbox.Creating}, {"replacing", codesandbox.Creating}, {"suspending", codesandbox.Sleeping},
		{"stopped", codesandbox.Stopped}, {"launch_failed", codesandbox.Stopped}, {"started", codesandbox.Running},
	} {
		mutex.Lock()
		created.State = sample.state
		mutex.Unlock()
		if row, err := provider.Describe(ctx, sandbox.ID()); err != nil || row.Status != sample.want {
			t.Fatalf("Fly state %q did not map to %q: %v", sample.state, sample.want, err)
		}
	}
	if err := sandbox.Sleep(ctx); err != nil {
		t.Fatal(err)
	}
	if row, err := provider.Describe(ctx, sandbox.ID()); err != nil || row.Status != codesandbox.Sleeping {
		t.Fatalf("sleep transition: %v", err)
	}
	if err := sandbox.Wake(ctx); err != nil {
		t.Fatal(err)
	}
	if result, err := sandbox.Exec(ctx, `printf '%s' "$GREETING"`, codesandbox.ExecOptions{Environment: map[string]string{"GREETING": "Go World"}}); err != nil || result.Stdout != "Go World" {
		t.Fatalf("machine exec: %v", err)
	}
	if err := sandbox.WriteFile(ctx, "go-file.bin", fixture); err != nil {
		t.Fatal(err)
	}
	if data, err := sandbox.ReadFile(ctx, "go-file.bin"); err != nil || !bytes.Equal(data, fixture) {
		t.Fatalf("binary round trip: %v", err)
	}
	if rows, err := sandbox.ReadDir(ctx, "/workspace"); err != nil || len(rows) != 2 || rows[0].Size != 7500 || !rows[1].Directory {
		t.Fatalf("directory listing: %v", err)
	}
	if err := sandbox.DeleteFile(ctx, "go-file.bin"); err != nil {
		t.Fatal(err)
	}
	if _, err := sandbox.ReadFile(ctx, "go-file.bin"); !errors.Is(err, codesandbox.ErrFileNotFound) {
		t.Fatalf("deleted file response: %v", err)
	}
	if _, err := sandbox.ReadFile(ctx, "/workspace/../go-file.bin"); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("unsafe file path: %v", err)
	}
	for range 2 {
		if err := provider.Destroy(ctx, sandbox.ID()); err != nil {
			t.Fatal(err)
		}
	}
	if handle, err := provider.Get(ctx, sandbox.ID()); handle != nil || !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("a 200 response for a destroyed Machine kept its sandbox handle alive")
	}
	if rows, err := provider.List(ctx, codesandbox.Query{ProjectID: project}); err != nil || len(rows) != 0 {
		t.Fatal("a destroyed Machine appeared in the project inventory")
	}
	t.Run("published_tombstone", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_FLYIO_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the pinned published Fly Machines provider")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", `
import assert from 'node:assert/strict';
import {createProvider,mapMachineState} from '@molecule/api-code-sandbox-flyio';
const [apiUrl,id]=process.argv.slice(1);
const states=['starting','replacing','suspending','stopped','launch_failed','started'];
assert.deepEqual(states.map(mapMachineState),['creating','creating','sleeping','stopped','stopped','running']);
assert.equal(await createProvider({apiUrl,apiToken:'go-fixture-token'}).get(id),null);
`, server.URL+"/v1", sandbox.ID())
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		if err := command.Run(); err != nil {
			t.Fatal("the Go and published Fly Machines tombstone behavior differed")
		}
	})
	mutex.Lock()
	defer mutex.Unlock()
	if creates != 1 || deletes != 1 || waits != 3 || executions != 10 {
		t.Fatalf("unexpected machine operations: creates=%d deletes=%d waits=%d executions=%d", creates, deletes, waits, executions)
	}
}

func TestFlyAppIdentityAndLocalConfiguration(t *testing.T) {
	provider, err := New(Config{Token: "go-fixture", AppPrefix: "go-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	a, errA := provider.appFor("go_a")
	b, errB := provider.appFor("go-a")
	if errA != nil || errB != nil || a == b || len(a) > 63 || !provider.appInNamespace(a) || !provider.appInNamespace(b) {
		t.Fatal("normalization collided across different projects")
	}
	if _, _, err := provider.parseID("outside:abcd1234"); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("foreign app accepted: %v", err)
	}
	if _, err := New(Config{Token: "go-fixture", APIURL: "http://example.invalid"}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("token accepted on insecure remote API: %v", err)
	}
}
