package audiorender

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func TestAudioHTTPJobsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("set MOLECULE_TEST_FFMPEG=1 to exercise the local audio renderer")
	}
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-audio-http", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	media, output := t.TempDir(), t.TempDir()
	source := writeTone(t, media)
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, handle)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NewHTTP(jobs, RouteOptions{}); err == nil {
		t.Fatal("an unauthenticated job handler was constructed")
	}
	handler, err := NewHTTP(jobs, RouteOptions{
		Authorize: func(r *http.Request) (string, bool) {
			actor := r.Header.Get("X-Go-Fixture-Actor")
			return actor, actor == "go-owner" || actor == "go-other"
		},
		Validate: func(_ context.Context, session Session, _ Options) error {
			if session.Channels[0].Clips[0].AudioURL != source {
				t.Error("application validation did not receive a confined media path")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	request := func(method, path, actor, body string, status int) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Go-Fixture-Actor", actor)
		response, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		payload, err := io.ReadAll(response.Body)
		if err != nil || response.StatusCode != status || response.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("audio endpoint returned status %d, expected %d", response.StatusCode, status)
		}
		return payload
	}
	const enqueue = "/render/audio"
	body := fmt.Sprintf(`{"session":{"duration":0.15,"channels":[{"id":"go-channel","clips":[{"audioUrl":%q,"startTime":0,"duration":0.1}]}]},"options":{"format":"wav","sampleRate":8000,"outputPath":"go-client-output.wav"}}`, filepath.Base(source))
	request(http.MethodPost, enqueue, "", body, http.StatusUnauthorized)
	request(http.MethodPost, enqueue, "go-owner", `{"session":{"duration":0.1,"channels":null}}`, http.StatusBadRequest)
	remote := strings.Replace(body, filepath.Base(source), "https://go.example.test/go-audio.wav", 1)
	request(http.MethodPost, enqueue, "go-owner", remote, http.StatusBadRequest)
	read := func(raw []byte) jobResponseBody {
		t.Helper()
		var result jobResponseBody
		if json.Unmarshal(raw, &result) != nil || result.ID == "" || strings.Contains(string(raw), `"session"`) {
			t.Fatal("audio endpoint returned an invalid job or leaked the stored session")
		}
		return result
	}
	first := read(request(http.MethodPost, enqueue, "go-owner", body, http.StatusAccepted))
	if first.Status != Queued || first.QueueName != "go-audio-http" || filepath.Dir(first.OutputPath) != output ||
		!strings.HasPrefix(filepath.Base(first.OutputPath), "go-audio-") || first.Options.SampleRate != 8000 {
		t.Fatal("the endpoint returned inconsistent queued render options")
	}
	path := "/render/jobs/" + first.ID
	request(http.MethodGet, path, "go-other", "", http.StatusNotFound)
	request(http.MethodDelete, path, "go-other", "", http.StatusNotFound)
	if got := read(request(http.MethodDelete, path, "go-owner", "", http.StatusOK)); got.Status != Cancelled || got.FinishedAt == "" {
		t.Fatal("the owner could not cancel a queued job")
	}
	request(http.MethodDelete, path, "go-owner", "", http.StatusConflict)
	second := read(request(http.MethodPost, enqueue, "go-owner", body, http.StatusAccepted))
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	deliveries, err := handle.Receive(ctx, queue.ReceiveOptions{Limit: 2, Visibility: 5 * time.Second})
	if err != nil || len(deliveries) != 2 {
		t.Fatal("the scoped queue did not receive the HTTP jobs")
	}
	for _, delivery := range deliveries {
		if err := jobs.Process(ctx, delivery.Message()); err != nil {
			t.Fatal(err)
		}
		if err := delivery.Ack(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if got := read(request(http.MethodGet, "/render/jobs/"+second.ID, "go-owner", "", http.StatusOK)); got.Status != Completed || got.StartedAt == "" || got.FinishedAt == "" {
		t.Fatal("FFmpeg completion did not reach the authenticated job endpoint")
	}
	files, err := os.ReadDir(output)
	if err != nil || len(files) != 1 || files[0].Name() != filepath.Base(second.OutputPath) {
		t.Fatal("the HTTP jobs produced an unexpected render output")
	}
}
