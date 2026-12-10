package sentry

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/errortracking"
)

func TestSentryMatchesPublishedEnvelopeSemantics(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_SENTRY_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript Sentry provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript Sentry fixture")
	}
	type event struct {
		Environment, Level, Message string
		Tags                        map[string]any
		User                        map[string]any
		Contexts                    map[string]map[string]any
		Extra                       map[string]any
		Exception                   json.RawMessage
	}
	events := make(chan event, 10)
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/go-sentry/api/17/envelope/" {
			t.Error("an event reached the wrong Sentry ingestion route")
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var body io.Reader = r.Body
		if r.Header.Get("Content-Encoding") == "gzip" {
			decoded, err := gzip.NewReader(body)
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			defer decoded.Close()
			body = decoded
		}
		payload, err := io.ReadAll(io.LimitReader(body, 1<<20))
		parts := bytes.SplitN(payload, []byte{'\n'}, 4)
		if err != nil || len(parts) < 3 {
			t.Error("incomplete Sentry envelope")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var header struct{ Type string }
		if json.Unmarshal(parts[1], &header) != nil {
			t.Error("invalid Sentry item header")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if header.Type == "event" {
			var captured event
			if json.Unmarshal(parts[2], &captured) != nil {
				t.Error("invalid Sentry event")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			select {
			case events <- captured:
			default:
				t.Error("too many Sentry fixture events")
			}
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer collector.Close()
	dsn := strings.Replace(collector.URL, "http://", "http://aabbccdd11223344aabbccdd11223344@", 1) + "/go-sentry/17"
	const script = `
import assert from 'node:assert/strict';
import {provider as p} from '@molecule/api-error-tracking-sentry';
assert.equal(p.captureMessage('go-disabled'),undefined);
assert.equal(await p.flush(3000),true);
process.env.SENTRY_DSN=process.env.GO_FIXTURE_DSN;
process.env.SENTRY_ENVIRONMENT='go-staging';
process.env.SENTRY_TRACES_SAMPLE_RATE='0';
p.setUser({id:'go-global-user'});
const perEvent={tags:{component:'go-billing'},extra:{phase:'go-validate'},request:{method:'POST',url:'https://example.test/go-path'},user:{id:'go-event-user'}};
assert.equal(typeof p.captureMessage('go-sentry-message','warning',perEvent),'string');
assert.equal(typeof p.captureException(new Error('go-sentry-exception')),'string');
p.setUser(null);
assert.equal(typeof p.captureMessage('go-sentry-cleared'),'string');
assert.equal(await p.flush(5000),true);
delete process.env.SENTRY_DSN;
assert.equal(p.captureMessage('go-disabled-again'),undefined);
`
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	cmd.Dir = reference
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_FIXTURE_DSN=" + dsn}
	if err := cmd.Run(); err != nil {
		t.Fatal("the published Sentry provider did not finish the test event lifecycle")
	}
	type canonical struct {
		Environment, Level, Name, User, Component, Phase, Method, URL string
	}
	read := func() map[string]canonical {
		t.Helper()
		readString := func(data map[string]any, name string) string { value, _ := data[name].(string); return value }
		result := make(map[string]canonical, len(events))
		for len(events) != 0 {
			captured := <-events
			name := captured.Message
			if name == "" && len(captured.Exception) != 0 {
				type exception struct{ Value string }
				var values []exception
				var err error
				if captured.Exception[0] == '[' {
					err = json.Unmarshal(captured.Exception, &values)
				} else {
					var wrapper struct{ Values []exception }
					err = json.Unmarshal(captured.Exception, &wrapper)
					values = wrapper.Values
				}
				if err != nil || len(values) == 0 {
					t.Fatal("Sentry delivered an invalid exception")
				}
				name = values[0].Value
			}
			phase := readString(captured.Extra, "phase")
			if phase == "" {
				phase = readString(captured.Contexts["details"], "phase")
			}
			request, _ := captured.Extra["request"].(map[string]any)
			if request == nil {
				request = captured.Contexts["request"]
			}
			result[name] = canonical{captured.Environment, captured.Level, name, readString(captured.User, "id"),
				readString(captured.Tags, "component"), phase, readString(request, "method"), readString(request, "url")}
		}
		return result
	}
	want := read()
	if len(want) != 3 || want["go-sentry-message"].User != "go-event-user" || want["go-sentry-cleared"].User != "" {
		t.Fatalf("published Sentry captured %d events. Message: %t. Scoped user: %t. Exception: %t. Cleared message: %t. Cleared user: %t.",
			len(want), want["go-sentry-message"].Name != "", want["go-sentry-message"].User == "go-event-user",
			want["go-sentry-exception"].Name != "", want["go-sentry-cleared"].Name != "", want["go-sentry-cleared"].User == "")
	}
	p, err := New(Config{DSN: dsn, Environment: "go-staging", HTTPClient: collector.Client()})
	if err != nil {
		t.Fatal(err)
	}
	p.SetUser(&errortracking.User{ID: "go-global-user"})
	message := p.CaptureMessage(ctx, "go-sentry-message", errortracking.Warning, errortracking.Context{
		Tags: map[string]any{"component": "go-billing"}, Extra: map[string]any{"phase": "go-validate"},
		Request: &errortracking.Request{Method: "POST", URL: "https://example.test/go-path"}, User: &errortracking.User{ID: "go-event-user"},
	})
	exception := p.CaptureException(ctx, errors.New("go-sentry-exception"), errortracking.Context{})
	p.SetUser(nil)
	cleared := p.CaptureMessage(ctx, "go-sentry-cleared", "", errortracking.Context{})
	if message == "" || exception == "" || cleared == "" || !p.Flush(ctx) {
		t.Fatal("the Go Sentry provider did not deliver all three scoped events")
	}
	if got := read(); !reflect.DeepEqual(got, want) {
		t.Fatalf("Go and the published provider delivered different Sentry event semantics: Go %+v, TypeScript %+v", got, want)
	}
}
