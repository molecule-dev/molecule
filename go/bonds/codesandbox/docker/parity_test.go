package docker

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestDockerHostingCapabilitiesAndConfigGuards(t *testing.T) {
	provider, err := New(Config{Scope: "go-host-cap"})
	if err != nil {
		t.Fatal(err)
	}
	caps := provider.HostingCapabilities()
	if !caps.LongLived || !caps.Routable {
		t.Fatalf("expected LongLived && Routable, got %+v", caps)
	}

	// Production guard: ambient plain-TCP DOCKER_HOST must be refused unless explicitly opted in.
	t.Setenv("NODE_ENV", "production")
	t.Setenv("DOCKER_SOCKET_PATH", "")
	t.Setenv("DOCKER_HOST", "tcp://10.0.0.5:2375")
	t.Setenv("MOL_DOCKER_ALLOW_PLAIN_TCP", "")
	if _, err := New(Config{Scope: "go-tcp-guard"}); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported for ambient plain TCP in production, got %v", err)
	}

	t.Setenv("MOL_DOCKER_ALLOW_PLAIN_TCP", "1")
	tcpProvider, err := New(Config{Scope: "go-tcp-guard"})
	if err != nil {
		t.Fatalf("expected plain TCP to succeed with MOL_DOCKER_ALLOW_PLAIN_TCP=1, got %v", err)
	}
	if tcpProvider.remoteHost != "10.0.0.5" {
		t.Fatalf("expected remoteHost=10.0.0.5, got %q", tcpProvider.remoteHost)
	}

	// Production guard: wildcard PublishHostIP must be refused unless explicitly opted in.
	t.Setenv("MOL_DOCKER_ALLOW_PUBLIC_BINDS", "")
	if _, err := New(Config{Scope: "go-bind-guard", PublishHostIP: "0.0.0.0"}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for wildcard PublishHostIP in production, got %v", err)
	}

	t.Setenv("MOL_DOCKER_ALLOW_PUBLIC_BINDS", "true")
	wildcardProvider, err := New(Config{Scope: "go-bind-guard", Host: "docker-node.internal", PublishHostIP: "0.0.0.0", PreviewPorts: []int{3000}})
	if err != nil {
		t.Fatalf("expected wildcard bind with opt-in to succeed, got %v", err)
	}
	state := inspection{}
	state.State.Running = true
	state.NetworkSettings.Ports = map[string][]struct{ HostIP, HostPort string }{
		"3000/tcp": {{"0.0.0.0", "40300"}},
	}
	want := []codesandbox.PortMapping{{SandboxPort: 3000, Host: "docker-node.internal", Port: 40300}}
	if got := wildcardProvider.previewMappings(state); !slices.Equal(got, want) {
		t.Fatalf("wildcard mapping mismatch: got %+v, want %+v", got, want)
	}

	// Invalid IP rejected.
	if _, err := New(Config{Scope: "go-bad-ip", PublishHostIP: "not-an-ip"}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for invalid PublishHostIP, got %v", err)
	}
}

func TestDockerTemplateLifecyclePublishFetchAndCreate(t *testing.T) {
	const scope = "go-tpl-scope"
	sandboxID := strings.Repeat("b", 64)
	captureID := strings.Repeat("c", 64)
	newBoxID := strings.Repeat("d", 64)

	var mu sync.Mutex
	images := map[string]struct {
		id     string
		size   int64
		labels map[string]string
	}{}
	inUseByContainer := ""
	failContainerList := false
	pushStreamError := ""
	pullStreamBody := ""
	pullStatus := http.StatusOK
	var captureHostConfig map[string]any
	var captureRemoved atomic.Bool
	var setuidStripped atomic.Bool
	var uploadedTar []byte
	var lastCreateImage string
	var lastPortBindings map[string]any
	var execSeq atomic.Int32
	execCmds := map[string]string{}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/containers/"+sandboxID+"/json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Id":     sandboxID,
				"State":  map[string]any{"Running": true},
				"Config": map[string]any{"Labels": map[string]string{labelScope: scope, labelProject: "proj"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/containers/"+newBoxID+"/json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Id":    newBoxID,
				"State": map[string]any{"Running": true},
				"Config": map[string]any{
					"Image":  lastCreateImage,
					"Labels": map[string]string{labelScope: scope, labelProject: "proj", labelPorts: "5173"},
				},
				"NetworkSettings": map[string]any{
					"Ports": map[string]any{
						"5173/tcp": []map[string]string{{"HostIP": "127.0.0.1", "HostPort": "45173"}},
					},
				},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/containers/"):
			if strings.HasSuffix(r.URL.Path, "/"+captureID) {
				captureRemoved.Store(true)
			}
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && r.URL.Path == "/containers/create":
			var body struct {
				Image      string            `json:"Image"`
				Labels     map[string]string `json:"Labels"`
				HostConfig map[string]any    `json:"HostConfig"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.HasPrefix(r.URL.Query().Get("name"), "mol-capture-") {
				captureHostConfig = body.HostConfig
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(map[string]string{"Id": captureID})
				return
			}
			lastCreateImage = body.Image
			if pb, ok := body.HostConfig["PortBindings"].(map[string]any); ok {
				lastPortBindings = pb
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": newBoxID})
		case r.Method == http.MethodPost && (r.URL.Path == "/containers/"+captureID+"/start" || r.URL.Path == "/containers/"+newBoxID+"/start"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/containers/"+sandboxID+"/archive":
			w.Header().Set("Content-Type", "application/x-tar")
			_, _ = w.Write([]byte("synthetic-tar-payload"))
		case r.Method == http.MethodPut && r.URL.Path == "/containers/"+captureID+"/archive":
			uploadedTar, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/containers/"+captureID+"/exec":
			var body struct {
				Cmd []string `json:"Cmd"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			eid := "exec-" + strings.Repeat("1", 59)
			if execSeq.Add(1) > 1 {
				eid = "exec-" + strings.Repeat("2", 59)
			}
			cmdJoined := strings.Join(body.Cmd, " ")
			execCmds[eid] = cmdJoined
			if strings.Contains(cmdJoined, "-perm /6000") && strings.Contains(cmdJoined, "chmod a-s") {
				setuidStripped.Store(true)
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": eid})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/exec/") && strings.HasSuffix(r.URL.Path, "/start"):
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/exec/") && strings.HasSuffix(r.URL.Path, "/json"):
			_ = json.NewEncoder(w).Encode(map[string]any{"Running": false, "ExitCode": 0})
		case r.Method == http.MethodPost && r.URL.Path == "/commit":
			repo := r.URL.Query().Get("repo")
			tag := r.URL.Query().Get("tag")
			comment := r.URL.Query().Get("comment")
			ref := repo + ":" + tag
			images[ref] = struct {
				id     string
				size   int64
				labels map[string]string
			}{
				id:   "sha256:1111222233334444",
				size: 4096,
				labels: map[string]string{
					labelTemplateID:    tag,
					labelTemplateLabel: comment,
				},
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": "sha256:1111222233334444"})
		case r.Method == http.MethodGet && r.URL.Path == "/images/json":
			var out []map[string]any
			for ref, img := range images {
				out = append(out, map[string]any{
					"Id":       img.id,
					"RepoTags": []string{ref},
					"Created":  int64(1765368000),
					"Size":     img.size,
					"Labels":   img.labels,
				})
			}
			_ = json.NewEncoder(w).Encode(out)
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/images/") && strings.HasSuffix(r.URL.Path, "/json"):
			ref := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/images/"), "/json")
			img, ok := images[ref]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "No such image"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Id":      img.id,
				"Created": "2026-12-10T12:00:00Z",
				"Size":    img.size,
				"Config":  map[string]any{"Labels": img.labels},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/containers/json":
			if failContainerList {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			var out []map[string]string
			if inUseByContainer != "" {
				out = append(out, map[string]string{"Image": inUseByContainer})
			}
			_ = json.NewEncoder(w).Encode(out)
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/images/"):
			if r.URL.Query().Get("force") != "" {
				t.Error("RemoveTemplate must not pass force=true")
			}
			ref := strings.TrimPrefix(r.URL.Path, "/images/")
			delete(images, ref)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/images/") && strings.HasSuffix(r.URL.Path, "/tag"):
			src := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/images/"), "/tag")
			dst := r.URL.Query().Get("repo") + ":" + r.URL.Query().Get("tag")
			if img, ok := images[src]; ok {
				images[dst] = img
			} else {
				images[dst] = struct {
					id     string
					size   int64
					labels map[string]string
				}{id: "sha256:9999", size: 2048, labels: map[string]string{labelTemplateID: r.URL.Query().Get("tag")}}
			}
			w.WriteHeader(http.StatusCreated)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/images/") && strings.HasSuffix(r.URL.Path, "/push"):
			if r.Header.Get("X-Registry-Auth") == "" {
				t.Error("push missing X-Registry-Auth header")
			}
			w.WriteHeader(http.StatusOK)
			if pushStreamError != "" {
				_, _ = io.WriteString(w, `{"status":"pushing"}`+"\n"+`{"errorDetail":{"message":"`+pushStreamError+`"}}`+"\n")
			} else {
				_, _ = io.WriteString(w, `{"status":"pushed"}`+"\n")
			}
		case r.Method == http.MethodPost && r.URL.Path == "/images/create":
			w.WriteHeader(pullStatus)
			_, _ = io.WriteString(w, pullStreamBody)
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/networks/"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Name":     scope + "-sandbox-preview",
				"Driver":   "bridge",
				"Internal": true,
				"Labels":   map[string]string{labelScope: scope},
				"Options":  map[string]string{bridgeIsolation: "false"},
			})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	client, err := nethttp.New(nethttp.Config{BaseURL: server.URL, Timeout: 5 * time.Second, RejectRedirects: true, MaxResponseBytes: maxReply})
	if err != nil {
		t.Fatal(err)
	}
	provider, err := New(Config{
		Scope:              scope,
		Client:             client,
		TemplateRepository: "mol-tpl",
		TemplateRegistry:   "registry.example.test",
		PreviewURLTemplate: "https://preview.example.test/{port}",
	})
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()

	// Reject invalid template IDs and traversal capture paths.
	if _, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{SandboxID: sandboxID, TemplateID: "../bad"}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for invalid template id, got %v", err)
	}
	if _, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{SandboxID: sandboxID, TemplateID: "ok-1", CapturePaths: []string{"/workspace/../etc"}}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatalf("expected ErrInput for traversal capture path, got %v", err)
	}

	// CommitTemplate happy path: hardened capture container, streamed tar, setuid strip, cleanup.
	tpl, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{
		SandboxID:    sandboxID,
		TemplateID:   "tpl-react-1",
		CapturePaths: []string{"/workspace/app"},
		Label:        "React starter",
	})
	if err != nil {
		t.Fatalf("CommitTemplate failed: %v", err)
	}
	if tpl.ID != "tpl-react-1" || tpl.Ref != "mol-tpl:tpl-react-1" || tpl.Label != "React starter" || tpl.InUse {
		t.Fatalf("unexpected committed template: %+v", tpl)
	}
	if captureHostConfig["NetworkMode"] != "none" || !captureRemoved.Load() || !setuidStripped.Load() || string(uploadedTar) != "synthetic-tar-payload" {
		t.Fatalf("capture invariants violated: net=%v removed=%v setuid=%v tar=%q", captureHostConfig["NetworkMode"], captureRemoved.Load(), setuidStripped.Load(), string(uploadedTar))
	}

	// ListTemplates filters by prefix.
	list, err := provider.ListTemplates(ctx, "tpl-react")
	if err != nil || len(list) != 1 || list[0].ID != "tpl-react-1" {
		t.Fatalf("ListTemplates failed: (%+v, %v)", list, err)
	}
	empty, err := provider.ListTemplates(ctx, "other-")
	if err != nil || len(empty) != 0 {
		t.Fatalf("ListTemplates prefix mismatch: (%+v, %v)", empty, err)
	}

	// Create from committed template + per-create PublishPorts + PreviewURLTemplate.
	box, err := provider.Create(ctx, codesandbox.Create{
		ProjectID:    "proj-1",
		Template:     "tpl-react-1",
		PublishPorts: []int{5173},
	})
	if err != nil {
		t.Fatalf("Create from committed template failed: %v", err)
	}
	if lastCreateImage != "mol-tpl:tpl-react-1" {
		t.Fatalf("Create did not boot committed template ref: got %q", lastCreateImage)
	}
	if _, ok := lastPortBindings["5173/tcp"]; !ok {
		t.Fatalf("per-create PublishPorts not bound: %+v", lastPortBindings)
	}
	previewURL, err := box.PreviewURL(5173)
	if err != nil || previewURL != "https://preview.example.test/45173" {
		t.Fatalf("PreviewURLTemplate mismatch: got (%q, %v)", previewURL, err)
	}

	// Missing template must fail rather than falling back to BaseImage.
	if _, err := provider.Create(ctx, codesandbox.Create{ProjectID: "proj-1", Template: "does-not-exist"}); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing template, got %v", err)
	}

	// Fail-safe InUse when container listing fails, and RemoveTemplate refusal when InUse.
	mu.Lock()
	failContainerList = true
	mu.Unlock()
	if err := provider.RemoveTemplate(ctx, "tpl-react-1"); !errors.Is(err, codesandbox.ErrTemplateInUse) {
		t.Fatalf("expected ErrTemplateInUse when container list fails, got %v", err)
	}
	mu.Lock()
	failContainerList = false
	inUseByContainer = "mol-tpl:tpl-react-1"
	mu.Unlock()
	if err := provider.RemoveTemplate(ctx, "tpl-react-1"); !errors.Is(err, codesandbox.ErrTemplateInUse) {
		t.Fatalf("expected ErrTemplateInUse for referenced image, got %v", err)
	}

	// PublishTemplate detects mid-stream NDJSON error on HTTP 200.
	mu.Lock()
	pushStreamError = "unauthorized: authentication required"
	mu.Unlock()
	if err := provider.PublishTemplate(ctx, "tpl-react-1"); !errors.Is(err, codesandbox.ErrUpstream) || !strings.Contains(err.Error(), "unauthorized") {
		t.Fatalf("expected stream error from PublishTemplate, got %v", err)
	}
	mu.Lock()
	pushStreamError = ""
	mu.Unlock()
	if err := provider.PublishTemplate(ctx, "tpl-react-1"); err != nil {
		t.Fatalf("PublishTemplate failed: %v", err)
	}

	// FetchTemplate: manifest unknown -> (nil, nil); valid pull -> tags & reads back.
	mu.Lock()
	pullStatus = http.StatusOK
	pullStreamBody = `{"error":"manifest unknown"}` + "\n"
	mu.Unlock()
	if fetched, err := provider.FetchTemplate(ctx, "missing-remote"); err != nil || fetched != nil {
		t.Fatalf("expected (nil, nil) for manifest unknown, got (%+v, %v)", fetched, err)
	}
	mu.Lock()
	pullStreamBody = `{"status":"Pull complete"}` + "\n"
	mu.Unlock()
	fetched, err := provider.FetchTemplate(ctx, "remote-tpl-2")
	if err != nil || fetched == nil || fetched.ID != "remote-tpl-2" {
		t.Fatalf("FetchTemplate failed: (%+v, %v)", fetched, err)
	}

	// Unreferenced template can be removed cleanly; removing absent template is idempotent.
	mu.Lock()
	inUseByContainer = ""
	mu.Unlock()
	if err := provider.RemoveTemplate(ctx, "tpl-react-1"); err != nil {
		t.Fatalf("RemoveTemplate failed: %v", err)
	}
	if err := provider.RemoveTemplate(ctx, "tpl-react-1"); err != nil {
		t.Fatalf("idempotent RemoveTemplate failed: %v", err)
	}
}

func TestDockerVerifyEgressTwoLegProbe(t *testing.T) {
	runCase := func(t *testing.T, outboundExit, hostExit int, gatewayIP string, wantState codesandbox.EgressState) {
		t.Helper()
		var createdCount, deletedCount atomic.Int32
		containerModes := map[string]string{}
		var mu sync.Mutex

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/info":
				_ = json.NewEncoder(w).Encode(map[string]string{"HostGatewayIP": gatewayIP})
			case r.Method == http.MethodGet && r.URL.Path == "/networks/bridge":
				_ = json.NewEncoder(w).Encode(map[string]any{"IPAM": map[string]any{"Config": []any{}}})
			case r.Method == http.MethodPost && r.URL.Path == "/containers/create":
				var body struct {
					Env        []string       `json:"Env"`
					HostConfig map[string]any `json:"HostConfig"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				if !slices.Contains(body.Env, "HTTP_PROXY=") || !slices.Contains(body.Env, "NODE_OPTIONS=") {
					t.Error("egress probe container did not blank proxy and NODE_OPTIONS env")
				}
				if body.HostConfig["ReadonlyRootfs"] != true {
					t.Error("egress probe container missing ReadonlyRootfs")
				}
				n := createdCount.Add(1)
				id := r.URL.Query().Get("name") + "-" + string(rune('0'+n))
				mu.Lock()
				containerModes[id] = r.URL.Query().Get("name")
				mu.Unlock()
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(map[string]string{"Id": id})
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/start"):
				w.WriteHeader(http.StatusNoContent)
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/logs"):
				_, _ = io.WriteString(w, egressListenerReady+"\n")
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/wait"):
				id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/containers/"), "/wait")
				mu.Lock()
				name := containerModes[id]
				mu.Unlock()
				code := outboundExit
				if strings.HasPrefix(name, "mol-egress-hostclient-") {
					code = hostExit
				}
				_ = json.NewEncoder(w).Encode(map[string]int{"StatusCode": code})
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/containers/"):
				deletedCount.Add(1)
				w.WriteHeader(http.StatusNoContent)
			default:
				t.Errorf("unexpected egress request %s %s", r.Method, r.URL.Path)
				w.WriteHeader(http.StatusBadRequest)
			}
		}))
		t.Cleanup(server.Close)

		client, err := nethttp.New(nethttp.Config{BaseURL: server.URL, Timeout: 5 * time.Second, RejectRedirects: true, MaxResponseBytes: maxReply})
		if err != nil {
			t.Fatal(err)
		}
		provider, err := New(Config{Scope: "go-egress", Client: client, EgressProbeTargets: "1.1.1.1:443,8.8.8.8:443"})
		if err != nil {
			t.Fatal(err)
		}
		verdict, err := provider.VerifyEgress(context.Background())
		if err != nil {
			t.Fatalf("VerifyEgress returned error: %v", err)
		}
		if verdict.State != wantState {
			t.Fatalf("got verdict %+v, want state %q", verdict, wantState)
		}
		if createdCount.Load() != deletedCount.Load() {
			t.Fatalf("probe containers leaked: created=%d deleted=%d", createdCount.Load(), deletedCount.Load())
		}
	}

	t.Run("filtered", func(t *testing.T) { runCase(t, 0, 0, "172.17.0.1", codesandbox.EgressFiltered) })
	t.Run("open-outbound", func(t *testing.T) { runCase(t, 9, 0, "172.17.0.1", codesandbox.EgressOpen) })
	t.Run("open-host-input", func(t *testing.T) { runCase(t, 0, 9, "172.17.0.1", codesandbox.EgressOpen) })
	t.Run("inconclusive-no-gateway", func(t *testing.T) { runCase(t, 0, 0, "", codesandbox.EgressInconclusive) })

	// Hostnames in EgressProbeTargets must be refused (inconclusive, never filtered).
	provider, err := New(Config{Scope: "go-egress-bad", EgressProbeTargets: "example.com:443"})
	if err != nil {
		t.Fatal(err)
	}
	verdict, err := provider.VerifyEgress(context.Background())
	if err != nil || verdict.State != codesandbox.EgressInconclusive {
		t.Fatalf("expected inconclusive for hostname target, got (%+v, %v)", verdict, err)
	}
}

func TestDockerSpawnHijackTTYAndMuxStreams(t *testing.T) {
	const scope = "go-spawn-scope"
	boxID := strings.Repeat("e", 64)
	ttyExecID := strings.Repeat("1", 64)
	muxExecID := strings.Repeat("2", 64)
	killExecID := strings.Repeat("3", 64)

	var resized atomic.Bool
	var stdinReceived bytes.Buffer
	var stdinMu sync.Mutex
	var killIssued atomic.Bool

	mux := http.NewServeMux()
	mux.HandleFunc("/containers/"+boxID+"/json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"Id":     boxID,
			"State":  map[string]any{"Running": true},
			"Config": map[string]any{"Labels": map[string]string{labelScope: scope, labelProject: "proj"}},
		})
	})
	mux.HandleFunc("/containers/"+boxID+"/exec", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tty bool     `json:"Tty"`
			Cmd []string `json:"Cmd"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(strings.Join(body.Cmd, " "), "kill -KILL 4242") {
			killIssued.Store(true)
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": killExecID})
			return
		}
		if body.Tty {
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": ttyExecID})
		} else {
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": muxExecID})
		}
	})
	mux.HandleFunc("/exec/"+ttyExecID+"/resize", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("h") == "40" && r.URL.Query().Get("w") == "120" {
			resized.Store(true)
		}
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/exec/"+ttyExecID+"/json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"Running": false, "Pid": 4242, "ExitCode": 0})
	})
	mux.HandleFunc("/exec/"+muxExecID+"/json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"Running": !killIssued.Load(), "Pid": 4242, "ExitCode": 7})
	})
	mux.HandleFunc("/exec/"+killExecID+"/start", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/exec/"+killExecID+"/json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"Running": false, "ExitCode": 0})
	})
	mux.HandleFunc("/exec/"+ttyExecID+"/start", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		hj, ok := w.(http.Hijacker)
		if !ok {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n")
		_, _ = rw.WriteString("tty-banner\r\n")
		_ = rw.Flush()
		buf := make([]byte, 64)
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		n, _ := rw.Read(buf)
		if n > 0 {
			stdinMu.Lock()
			stdinReceived.Write(buf[:n])
			stdinMu.Unlock()
		}
	})
	mux.HandleFunc("/exec/"+muxExecID+"/start", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		hj, ok := w.(http.Hijacker)
		if !ok {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n")
		writeFrame := func(stream byte, data string) {
			var hdr [8]byte
			hdr[0] = stream
			binary.BigEndian.PutUint32(hdr[4:8], uint32(len(data)))
			_, _ = rw.Write(hdr[:])
			_, _ = rw.WriteString(data)
		}
		writeFrame(1, "hello-stdout")
		writeFrame(2, "hello-stderr")
		_ = rw.Flush()
	})

	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	client, err := nethttp.New(nethttp.Config{BaseURL: server.URL, Timeout: 5 * time.Second, RejectRedirects: true, MaxResponseBytes: maxReply})
	if err != nil {
		t.Fatal(err)
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	addr := server.Listener.Addr().String()
	provider, err := New(Config{
		Scope:  scope,
		Client: client,
		DialHijack: func(ctx context.Context) (net.Conn, error) {
			return dialer.DialContext(ctx, "tcp", addr)
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	box := &sandbox{provider: provider, id: boxID}

	// 1) TTY mode: raw ProcessPTY stream, WriteInput, Resize, Wait exit 0.
	ttyProc, err := box.Spawn(ctx, "sh", codesandbox.SpawnOptions{
		Terminal: &codesandbox.TerminalSize{Columns: 80, Rows: 24},
	})
	if err != nil {
		t.Fatalf("Spawn TTY failed: %v", err)
	}
	if ttyProc.PID() != 4242 {
		t.Fatalf("expected PID 4242, got %d", ttyProc.PID())
	}
	if err := ttyProc.Resize(ctx, codesandbox.TerminalSize{Columns: 120, Rows: 40}); err != nil {
		t.Fatalf("Resize failed: %v", err)
	}
	if err := ttyProc.WriteInput(ctx, []byte("exit\n")); err != nil {
		t.Fatalf("WriteInput failed: %v", err)
	}
	var ptyOut bytes.Buffer
	for chunk := range ttyProc.Output() {
		if chunk.Stream != codesandbox.ProcessPTY {
			t.Fatalf("expected ProcessPTY stream, got %q", chunk.Stream)
		}
		ptyOut.Write(chunk.Data)
	}
	code, err := ttyProc.Wait(ctx)
	if err != nil || code != 0 {
		t.Fatalf("TTY Wait failed: (%d, %v)", code, err)
	}
	if ptyOut.String() != "tty-banner\r\n" || !resized.Load() {
		t.Fatalf("unexpected TTY output %q or resized=%v", ptyOut.String(), resized.Load())
	}
	stdinMu.Lock()
	gotStdin := stdinReceived.String()
	stdinMu.Unlock()
	if gotStdin != "exit\n" {
		t.Fatalf("stdin mismatch: got %q", gotStdin)
	}

	// 2) Non-TTY mode: 8-byte Docker multiplexed stdout/stderr framing + Kill.
	muxProc, err := box.Spawn(ctx, "node index.js", codesandbox.SpawnOptions{})
	if err != nil {
		t.Fatalf("Spawn non-TTY failed: %v", err)
	}
	var stdout, stderr bytes.Buffer
	for chunk := range muxProc.Output() {
		switch chunk.Stream {
		case codesandbox.ProcessStdout:
			stdout.Write(chunk.Data)
		case codesandbox.ProcessStderr:
			stderr.Write(chunk.Data)
		default:
			t.Fatalf("unexpected stream %q", chunk.Stream)
		}
	}
	if stdout.String() != "hello-stdout" || stderr.String() != "hello-stderr" {
		t.Fatalf("mux streams mismatch: stdout=%q stderr=%q", stdout.String(), stderr.String())
	}
	if err := muxProc.Kill(ctx); err != nil {
		t.Fatalf("Kill failed: %v", err)
	}
	if !killIssued.Load() {
		t.Fatal("Kill did not signal remote guest PID")
	}
	code, err = muxProc.Wait(ctx)
	if err != nil || code != 7 {
		t.Fatalf("mux Wait failed: (%d, %v)", code, err)
	}
}
