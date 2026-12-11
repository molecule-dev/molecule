package e2b

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestE2BSpawnStreamsAndAcceptsInput(t *testing.T) {
	for _, name := range []string{"pipes", "terminal"} {
		t.Run(name, func(t *testing.T) {
			pty := name == "terminal"
			input := make(chan []byte, 1)
			var resized atomic.Bool
			writeEvent := func(w http.ResponseWriter, key string, data any) {
				t.Helper()
				flag, value := byte(0), map[string]any{"event": map[string]any{key: data}}
				if key == "" {
					flag, value = 2, map[string]any{}
				}
				frame, err := frameJSON(value)
				if err != nil {
					t.Error("could not encode E2B command fixture")
					return
				}
				frame[0] = flag
				_, _ = w.Write(frame)
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.Header.Get("X-Access-Token") != "go-process-guest" ||
					r.Header.Get("X-API-Key") != "" || r.Header.Get("E2b-Sandbox-Id") != "go-sandbox-process" {
					t.Error("process request escaped the guest authorization scope")
				}
				switch r.URL.Path {
				case "/process.Process/Start":
					flag, frame, err := readFrame(r.Body)
					var request startProcess
					if err != nil || flag != 0 || json.Unmarshal(frame, &request) != nil || request.Stdin == pty || (request.PTY != nil) != pty {
						t.Error("process startup did not configure the expected IO mode")
					}
					if pty && (request.PTY == nil || request.PTY.Size.Columns != 80 || request.Process.Environment["TERM"] != "xterm-256color") {
						t.Error("terminal startup omitted its initial geometry or environment")
					}
					w.Header().Set("Content-Type", connectJSON)
					writeEvent(w, "start", map[string]int{"pid": 123})
					stream := "stdout"
					if pty {
						stream = "pty"
					}
					writeEvent(w, "data", map[string][]byte{stream: []byte("go-ready")})
					w.(http.Flusher).Flush()
					select {
					case data := <-input:
						writeEvent(w, "data", map[string][]byte{stream: data})
					case <-r.Context().Done():
						return
					}
					if !pty {
						writeEvent(w, "data", map[string][]byte{"stderr": []byte("go-stderr")})
					}
					writeEvent(w, "end", map[string]int{"exitCode": 17})
					writeEvent(w, "", nil)
				case "/process.Process/SendInput":
					var data struct {
						Process struct{ PID uint32 }
						Input   map[string][]byte
					}
					key := "stdin"
					if pty {
						key = "pty"
					}
					if json.NewDecoder(r.Body).Decode(&data) != nil || data.Process.PID != 123 || len(data.Input) != 1 || len(data.Input[key]) == 0 {
						t.Error("input did not preserve the process ID or stream type")
					}
					input <- data.Input[key]
					_, _ = w.Write([]byte(`{}`))
				case "/process.Process/Update":
					var data struct {
						Process struct{ PID uint32 }
						PTY     terminal
					}
					if json.NewDecoder(r.Body).Decode(&data) != nil || !pty || data.Process.PID != 123 || data.PTY.Size.Rows != 48 || data.PTY.Size.Columns != 100 {
						t.Error("resize did not preserve geometry or process identity")
					}
					resized.Store(true)
					_, _ = w.Write([]byte(`{}`))
				default:
					t.Error("unexpected E2B streaming process request")
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			p, err := New(Config{Scope: "go-spawn-scope", APIKey: "go-process-api", BaseURL: server.URL, GuestURL: server.URL})
			if err != nil {
				t.Fatal(err)
			}
			h, err := p.handle(sandboxWire{ID: "go-sandbox-process", GuestToken: "go-process-guest"})
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			options := codesandbox.SpawnOptions{}
			expectedStream := codesandbox.ProcessStdout
			if pty {
				options.Terminal = &codesandbox.TerminalSize{Columns: 80, Rows: 24}
				expectedStream = codesandbox.ProcessPTY
			}
			child, err := h.Spawn(ctx, "go-fixture-command", options)
			if err != nil || child.PID() != 123 {
				t.Fatal("process did not acknowledge its actual PID")
			}
			select {
			case got := <-child.Output():
				if got.Stream != expectedStream || string(got.Data) != "go-ready" {
					t.Fatal("process did not buffer early output or distinguish its stream")
				}
			case <-ctx.Done():
				t.Fatal("process did not stream output before waiting for input")
			}
			if err := child.Resize(ctx, codesandbox.TerminalSize{Columns: 100, Rows: 48}); pty && err != nil || !pty && !errors.Is(err, codesandbox.ErrUnsupported) {
				t.Fatal("process did not report whether terminal resize is supported")
			}
			marker := []byte{'g', 'o', 0, 240}
			if err := child.WriteInput(ctx, marker); err != nil {
				t.Fatal("could not submit binary process input")
			}
			messages := make(map[codesandbox.ProcessStream][]byte)
			for output := range child.Output() {
				messages[output.Stream] = append(messages[output.Stream], output.Data...)
			}
			exit, err := child.Wait(ctx)
			if err != nil || exit != 17 || !bytes.Equal(messages[expectedStream], marker) || resized.Load() != pty ||
				!pty && string(messages[codesandbox.ProcessStderr]) != "go-stderr" || child.Kill(ctx) != nil {
				t.Fatal("the process lost input, stderr, resize state, or its real nonzero exit status")
			}
		})
	}
}
