package sprites

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	fly "github.com/superfly/sprites-go"
)

func TestSpritesExecTerminalFramesAndCancellation(t *testing.T) {
	var calls int
	var mutex sync.Mutex
	cancelReady := make(chan struct{})
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-sprite-fixture" || r.URL.Query().Get("stdin") != "false" {
			t.Error("missing authenticated execution handshake")
		}
		connection, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			t.Error("execution fixture did not upgrade to WebSocket")
			return
		}
		defer connection.Close()
		mutex.Lock()
		calls++
		mutex.Unlock()
		switch r.URL.Query().Get("path") {
		case "go-json-exit":
			_ = connection.WriteMessage(websocket.TextMessage, []byte(`{"type":"session_info"}`))
			_ = connection.WriteMessage(websocket.BinaryMessage, append([]byte{byte(fly.StreamStdout)}, "go-json-output"...))
			_ = connection.WriteMessage(websocket.TextMessage, []byte(`{"type":"exit","exit_code":19}`))
		case "go-limit":
			frame := make([]byte, maxExecStreamBytes+2)
			frame[0] = byte(fly.StreamStderr)
			_ = connection.WriteMessage(websocket.BinaryMessage, frame)
		case "go-cancel":
			close(cancelReady)
			_ = connection.SetReadDeadline(time.Now().Add(2 * time.Second))
			for {
				if _, _, err := connection.ReadMessage(); err != nil {
					return
				}
			}
		default:
			t.Error("unexpected execution fixture case")
		}
	}))
	defer server.Close()
	provider, err := New(Config{Token: "go-sprite-fixture", BaseURL: server.URL, HTTPClient: server.Client()})
	if err != nil {
		t.Fatal("could not configure the socket fixture")
	}
	s := sandbox{provider: provider, name: "go-sprite"}
	result, err := s.runSocket(t.Context(), "go-json-exit", nil, "", "")
	if err != nil || result.ExitCode != 19 || result.Stdout != "go-json-output" {
		t.Fatal("text terminal frame lost the preceding output or terminal code")
	}
	if _, err := s.runSocket(t.Context(), "go-limit", nil, "", ""); !errors.Is(err, codesandbox.ErrOutput) {
		t.Fatal("oversized frame passed the execution output bound")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	exited := make(chan error, 1)
	go func() {
		_, err := s.runSocket(ctx, "go-cancel", nil, "", "")
		exited <- err
	}()
	select {
	case <-cancelReady:
	case <-time.After(5 * time.Second):
		t.Fatal("execution did not open the waiting socket")
	}
	cancel()
	select {
	case err := <-exited:
		if err == nil {
			t.Fatal("canceled execution returned a successful socket result")
		}
	case <-time.After(time.Second):
		t.Fatal("canceled execution did not release its waiting socket")
	}
	mutex.Lock()
	defer mutex.Unlock()
	if calls != 3 {
		t.Fatal("one of the execution transport paths did not reach the TLS fixture")
	}
}

func TestSpritesRESTAndWebSocketProtocol(t *testing.T) {
	const id = "go-sprite-go-project"
	const route = "/v1/sprites/" + id
	const synthetic = "go-ephemeral-fixture-value"
	var mutex sync.Mutex
	var created bool
	var labels []string
	var network []NetworkRule
	var file []byte
	var deleteCount, networkChanges, socketCalls int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-sprite-fixture" {
			t.Error("missing Sprites API authentication")
		}
		if r.URL.Path == route+"/exec" {
			query := r.URL.Query()
			if len(query["env"]) != 0 || strings.Contains(r.URL.RawQuery, synthetic) {
				t.Error("runtime environment reached the WebSocket URL")
			}
			connection, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
			if err != nil {
				t.Error("Sprites exec WebSocket did not open")
				return
			}
			defer connection.Close()
			mutex.Lock()
			socketCalls++
			mutex.Unlock()
			stdout, stderr, code := "go-stdout", "go-stderr", 7
			switch query.Get("path") {
			case "curl":
				switch {
				case slices.Contains(query["cmd"], "https://api.example.org/"):
					stdout, stderr, code = "401", "", 0
				case slices.Contains(query["cmd"], "https://example.com/"):
					stdout, stderr, code = "000", "", 6
				default:
					t.Error("unexpected connectivity probe host")
				}
			case "/bin/sh":
				if query.Get("stdin") != "true" || !slices.Contains(query["cmd"], "go-sprite-env") || query.Get("dir") != "/workspace" {
					t.Error("execution environment was not sent on stdin")
				}
				var input bytes.Buffer
				_ = connection.SetReadDeadline(time.Now().Add(2 * time.Second))
				for {
					_, frame, err := connection.ReadMessage()
					if err != nil || len(frame) == 0 {
						t.Error("unable to read Sprites exec stdin")
						return
					}
					if frame[0] == byte(fly.StreamStdinEOF) {
						break
					}
					if frame[0] == byte(fly.StreamStdin) {
						input.Write(frame[1:])
					}
				}
				if input.String() != "GO_FIXTURE "+base64.StdEncoding.EncodeToString([]byte(synthetic))+"\n" {
					t.Error("incorrect runtime environment input frame")
				}
			default:
				t.Error("unexpected Sprites command executable")
			}
			_ = connection.WriteMessage(websocket.BinaryMessage, append([]byte{byte(fly.StreamStdout)}, []byte(stdout)...))
			_ = connection.WriteMessage(websocket.BinaryMessage, append([]byte{byte(fly.StreamStderr)}, []byte(stderr)...))
			_ = connection.WriteMessage(websocket.BinaryMessage, []byte{byte(fly.StreamExit), byte(code)})
			return
		}
		mutex.Lock()
		defer mutex.Unlock()
		w.Header().Set("Content-Type", "application/json")
		reply := func(value any) { _ = json.NewEncoder(w).Encode(value) }
		info := func() fly.SpriteInfo {
			return fly.SpriteInfo{Name: id, Status: "running", URL: "https://go-sprite-fixture.sprites.app", Labels: labels}
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/sprites":
			if created {
				w.WriteHeader(http.StatusConflict)
				return
			}
			var input struct {
				Name        string            `json:"name"`
				Labels      []string          `json:"labels"`
				Environment map[string]string `json:"environment"`
				Settings    fly.URLSettings   `json:"url_settings"`
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Name != id || input.Settings.Auth != "sprite" || input.Environment["GO_APP"] != "go-app" {
				t.Error("Sprite creation missed private defaults or configured environment")
			}
			labels, created = input.Labels, true
			w.WriteHeader(http.StatusCreated)
			reply(info())
		case "GET " + route:
			if !created {
				http.NotFound(w, r)
				return
			}
			reply(info())
		case "GET /v1/sprites":
			if r.URL.Query().Get("prefix") != "go-sprite-" {
				t.Error("list omitted provider scope")
			}
			if r.URL.Query().Get("continuation_token") == "" {
				reply(fly.SpriteList{Sprites: []fly.SpriteInfo{{Name: "go-sprite-foreign"}}, HasMore: true, NextContinuationToken: "go+page"})
			} else {
				if r.URL.Query().Get("continuation_token") != "go+page" {
					t.Error("list pagination token changed")
				}
				reply(fly.SpriteList{Sprites: []fly.SpriteInfo{info()}})
			}
		case "PUT " + route:
			var input fly.UpdateSpriteRequest
			if json.NewDecoder(r.Body).Decode(&input) != nil || len(input.Labels) != len(labels) {
				t.Error("lifetime update did not preserve labels")
			}
			labels = input.Labels
			reply(info())
		case "POST " + route + "/policy/network":
			var input struct {
				Rules []NetworkRule `json:"rules"`
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || len(input.Rules) != 1 || input.Rules[0].Action != "allow" {
				t.Error("incorrect network policy payload")
			}
			network, networkChanges = input.Rules, networkChanges+1
			w.WriteHeader(http.StatusNoContent)
		case "GET " + route + "/policy/network":
			reply(map[string]any{"rules": network})
		case "PUT " + route + "/fs/write":
			if r.URL.Query().Get("path") != "/workspace/go-file.bin" || r.URL.Query().Get("mode") != "0600" || r.Header.Get("Content-Type") != "application/octet-stream" {
				t.Error("file upload has wrong path or permissions")
			}
			file, _ = io.ReadAll(r.Body)
		case "GET " + route + "/fs/read":
			if file == nil {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(file)
		case "GET " + route + "/fs/list":
			reply(map[string]any{"entries": []map[string]any{{"name": "go-file.bin", "size": len(file), "isDir": false}}})
		case "DELETE " + route + "/fs/delete":
			file = nil
		case "DELETE " + route:
			created = false
			deleteCount++
		default:
			t.Errorf("unexpected Sprites fixture request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	provider, err := New(Config{Token: "go-sprite-fixture", BaseURL: server.URL, NamePrefix: "go-sprite-", NetworkRules: []NetworkRule{{Domain: "registry.example.org", Action: "allow"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	ctx := t.Context()
	settings := codesandbox.Create{ProjectID: "go-project", Labels: map[string]string{"owner": "go-owner"}, Env: map[string]string{"GO_APP": "go-app"}, Lifetime: 20 * time.Minute}
	widget, err := provider.Create(ctx, settings)
	if err != nil || widget.ID() != id {
		t.Fatalf("Sprite creation failed: %v", err)
	}
	if adopted, err := provider.Create(ctx, settings); err != nil || adopted.ID() != id {
		t.Fatalf("same project's conflict could not be adopted: %v", err)
	}
	if preview, err := widget.PreviewURL(5173); err != nil || preview != "https://go-sprite-fixture.sprites.app" {
		t.Fatalf("Sprite preview URL: %v", err)
	}
	rows, err := provider.List(ctx, codesandbox.Query{Statuses: []codesandbox.Status{codesandbox.Running},
		Labels: map[string]string{"owner": "go-owner"}})
	if err != nil || len(rows) != 1 || rows[0].ProjectID != "go-project" || rows[0].Labels["owner"] != "go-owner" {
		t.Fatalf("namespace-scoped paginated listing: %v", err)
	}
	if err := widget.KeepAlive(ctx, time.Hour); err != nil {
		t.Fatal(err)
	}
	if row, err := provider.Describe(ctx, id); err != nil || !row.EndsAt.After(rows[0].EndsAt) {
		t.Fatalf("deadline extension: %v", err)
	}
	restricted := widget.(codesandbox.RestrictedNetwork)
	if err := restricted.RestrictNetwork(ctx, []string{"api.example.org"}); err != nil {
		t.Fatal(err)
	}
	if err := restricted.VerifyNetwork(ctx, "api.example.org"); err != nil {
		t.Fatal(err)
	}
	result, err := widget.Exec(ctx, `printf test`, codesandbox.ExecOptions{Directory: "/workspace", Environment: map[string]string{"GO_FIXTURE": synthetic}})
	if err != nil || result.ExitCode != 7 || result.Stdout != "go-stdout" || result.Stderr != "go-stderr" {
		t.Fatalf("Sprite exit and output contracts: %+v %v", result, err)
	}
	binary := []byte{0, 255, 0, 44}
	if err := widget.WriteFile(ctx, "/workspace/go-file.bin", binary); err != nil {
		t.Fatal(err)
	}
	if output, err := widget.ReadFile(ctx, "/workspace/go-file.bin"); err != nil || !bytes.Equal(output, binary) {
		t.Fatalf("Sprite binary file round trip: %v", err)
	}
	if entries, err := widget.ReadDir(ctx, "/workspace"); err != nil || len(entries) != 1 || entries[0].Size != int64(len(binary)) {
		t.Fatalf("Sprite directory list: %v", err)
	}
	if err := widget.DeleteFile(ctx, "/workspace/go-file.bin"); err != nil {
		t.Fatal(err)
	}
	if _, err := widget.ReadFile(ctx, "/workspace/go-file.bin"); !errors.Is(err, codesandbox.ErrFileNotFound) {
		t.Fatalf("Sprite missing file status: %v", err)
	}
	if err := provider.Destroy(ctx, id); err != nil {
		t.Fatal(err)
	}
	if err := provider.Destroy(ctx, id); err != nil {
		t.Fatal(err)
	}
	mutex.Lock()
	defer mutex.Unlock()
	if deleteCount != 1 || socketCalls != 3 || networkChanges != 3 {
		t.Fatalf("unexpected Sprite operations: delete=%d exec=%d policy=%d", deleteCount, socketCalls, networkChanges)
	}
}
