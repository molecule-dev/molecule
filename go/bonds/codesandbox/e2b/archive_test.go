package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestE2BArchiveStreamsBoundedBytesAndCleansScratch(t *testing.T) {
	for _, fixture := range []struct {
		name string
		size string
		body string
		fail bool
	}{{"complete", "7", "go-tar\n", false}, {"short", "8", "go-tar\n", true}, {"extra", "6", "go-tar\n", true}, {"over-budget", "100", "", true}} {
		t.Run(fixture.name, func(t *testing.T) {
			var archive atomic.Value
			archive.Store("")
			var reads, removals atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Access-Token") != "go-archive-guest" || r.Header.Get("X-API-Key") != "" {
					t.Error("archive access crossed its guest authorization scope")
				}
				switch r.Method + " " + r.URL.Path {
				case "POST /process.Process/Start":
					var request startProcess
					flags, data, err := readFrame(r.Body)
					if err != nil || flags != 0 || json.Unmarshal(data, &request) != nil || len(request.Process.Arguments) != 3 {
						t.Error("invalid archive creation command")
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					command := request.Process.Arguments[2]
					match := regexp.MustCompile(`/tmp/go-molecule-archive-[a-f0-9-]+\.tar`).FindString(command)
					if match == "" || !strings.Contains(command, "-- 'go dir'\"'\"'s'") || !strings.Contains(command, "-C '/tmp'") || !strings.Contains(command, "ulimit -f 1") {
						t.Error("the archive command did not quote the root or bound the output file")
					}
					archive.Store(match)
					w.Header().Set("Content-Type", connectJSON)
					for _, event := range []map[string]any{
						{"start": map[string]int{"pid": 31}},
						{"data": map[string][]byte{"stdout": []byte(fixture.size + "\n")}},
						{"end": map[string]int{"exitCode": 0}},
					} {
						frame, _ := frameJSON(map[string]any{"event": event})
						_, _ = w.Write(frame)
					}
					frame, _ := frameJSON(map[string]any{})
					frame[0] = 2
					_, _ = w.Write(frame)
				case "GET /files":
					if r.URL.Query().Get("path") != archive.Load().(string) || archive.Load().(string) == "" {
						t.Error("the archive download did not bind its exact guest scratch path")
					}
					reads.Add(1)
					_, _ = io.WriteString(w, fixture.body)
				case "POST /filesystem.Filesystem/Remove":
					var data struct{ Path string }
					if json.NewDecoder(r.Body).Decode(&data) != nil || data.Path != archive.Load().(string) || data.Path == "" {
						t.Error("archive cleanup did not bind its exact guest scratch path")
					}
					removals.Add(1)
					_, _ = io.WriteString(w, `{}`)
				default:
					t.Error("unexpected archive operation")
					w.WriteHeader(http.StatusBadRequest)
				}
			}))
			defer server.Close()
			p, err := New(Config{Scope: "go-archive-scope", APIKey: "go-archive-fixture", BaseURL: server.URL, GuestURL: server.URL})
			if err != nil {
				t.Fatal(err)
			}
			h, err := p.handle(sandboxWire{ID: "go-archive-sandbox", GuestToken: "go-archive-guest"})
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			stream, err := h.ExportFiles(ctx, "/tmp/go dir's/", codesandbox.ArchiveOptions{MaxBytes: 32, Timeout: 4 * time.Second})
			if fixture.name == "over-budget" {
				if !errors.Is(err, codesandbox.ErrOutput) || stream != nil || reads.Load() != 0 || removals.Load() != 1 {
					t.Fatal("an oversized archive was downloaded or left scratch behind")
				}
				return
			}
			if err != nil {
				t.Fatal("could not open the streamed guest archive")
			}
			data, err := io.ReadAll(stream)
			if fixture.fail && !errors.Is(err, codesandbox.ErrOutput) || !fixture.fail && (err != nil || string(data) != fixture.body) {
				t.Fatal("the archive reader did not enforce the confirmed byte count")
			}
			if err := stream.Close(); err != nil || reads.Load() != 1 || removals.Load() != 1 {
				t.Fatal("archive cleanup was skipped or ran more than once")
			}
		})
	}
}
