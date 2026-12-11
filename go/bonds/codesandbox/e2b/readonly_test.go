package e2b

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestE2BReadOnlyDoesNotConnectOrWake(t *testing.T) {
	const scope = "go-readonly-scope"
	const id = "go-readonly-sandbox"
	const filename = "/tmp/go-passive.bin"
	contents := []byte{'g', 'o', '-', 0, 253}
	var mode, reads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Error("passive access attempted a mutation")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		switch r.URL.Path {
		case "/sandboxes/" + id:
			if r.Header.Get("X-API-Key") != "go-readonly-api-fixture" || r.Header.Get("X-Access-Token") != "" {
				t.Error("passive state lookup used the wrong control-plane authorization")
			}
			autoResume, state := false, "running"
			wire := sandboxWire{ID: id, State: state, GuestToken: "go-passive-guest-fixture", Metadata: map[string]string{scopeLabel: scope},
				Lifecycle: &sandboxLifecycle{AutoResume: &autoResume}}
			switch mode.Load() {
			case 1:
				wire.State = "paused"
			case 2:
				autoResume = true
			case 3:
				wire.Lifecycle.AutoResume = nil
			case 4:
				wire.GuestToken = ""
			case 5:
				w.WriteHeader(http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(wire)
		case "/files":
			if r.Header.Get("X-Access-Token") != "go-passive-guest-fixture" || r.Header.Get("X-API-Key") != "" || r.URL.Query().Get("path") != filename {
				t.Error("passive file access failed to scope the guest credential and file path")
			}
			reads.Add(1)
			_, _ = w.Write(contents)
		default:
			t.Error("passive access attempted an unexpected request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	p, err := New(Config{Scope: scope, APIKey: "go-readonly-api-fixture", BaseURL: server.URL, GuestURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	reader, err := p.ReadOnly(ctx, id)
	if err != nil || reader == nil {
		t.Fatal("a running sandbox with auto-resume off did not expose its reader")
	}
	if data, err := reader.ReadFile(ctx, filename); err != nil || !bytes.Equal(data, contents) || reads.Load() != 1 {
		t.Fatal("passive access did not preserve exact guest file bytes")
	}
	for _, state := range []int32{1, 2, 3, 4} {
		mode.Store(state)
		if fresh, err := p.ReadOnly(ctx, id); fresh != nil || err != nil {
			t.Fatal("a guest without confirmed passive access exposed a reader")
		}
		if _, err := reader.ReadFile(ctx, filename); !errors.Is(err, codesandbox.ErrUnsupported) || reads.Load() != 1 {
			t.Fatal("an already-issued reader did not recheck passive access")
		}
	}
	mode.Store(5)
	if fresh, err := p.ReadOnly(ctx, id); fresh != nil || !errors.Is(err, codesandbox.ErrUpstream) {
		t.Fatal("a failed control-plane lookup was reported as unavailable without an error")
	}
}
