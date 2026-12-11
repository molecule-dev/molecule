package videorender

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func TestVideoHTTPValidationAndParity(t *testing.T) {
	jobs, _ := videoJobs(t)
	var seenFormat Format
	handler, err := Handler(jobs, HTTPOptions{
		Owner: func(r *http.Request) (string, bool) {
			actor := r.Header.Get("X-Actor")
			return actor, actor != ""
		},
		Validate: func(_ context.Context, _ string, tl Timeline, opts Options) error {
			seenFormat = opts.Format
			if tl.Duration > 30 {
				return errors.New("timeline duration exceeds tier limit")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	const baseTimeline = `{"duration":1,"resolution":{"width":96,"height":64},"fps":24,"tracks":[]}`
	cases := []struct {
		body string
		want string
	}{
		{`null`, "Request body must be a JSON object"},
		{`[]`, "Request body must be a JSON object"},
		{`{}`, "Request body must contain `timeline`"},
		{`{"timeline":[]}`, "Request body must contain `timeline`"},
		{`{"timeline":` + baseTimeline + `,"options":[]}`, "`options` must be an object"},
		{`{"timeline":` + baseTimeline + `,"options":"bad"}`, "`options` must be an object"},
		{`{"timeline":` + baseTimeline + `,"options":{"format":"avi"}}`, "options.format must be one of: mp4, webm"},
		{`{"timeline":` + baseTimeline + `,"options":{"codec":"h264"}}`, "options.codec must be one of: libx264, libx265, libvpx, libvpx-vp9, libaom-av1"},
		{`{"timeline":{"duration":60,"resolution":{"width":96,"height":64},"fps":24,"tracks":[]}}`, "timeline duration exceeds tier limit"},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/render/video", strings.NewReader(tc.body))
		req.Header.Set("X-Actor", "owner-1")
		handler.ServeHTTP(rec, req)
		var decoded map[string]string
		if rec.Code != http.StatusBadRequest || rec.Header().Get("Cache-Control") != "no-store" ||
			json.Unmarshal(rec.Body.Bytes(), &decoded) != nil || decoded["error"] != tc.want {
			t.Fatalf("body=%s => %d %s, want 400 %q", tc.body, rec.Code, rec.Body.String(), tc.want)
		}
	}

	// Valid enqueue defaults options.Format to MP4 before Validate runs.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/render/video", strings.NewReader(`{"timeline":`+baseTimeline+`}`))
	req.Header.Set("X-Actor", "owner-1")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted || seenFormat != MP4 {
		t.Fatalf("valid enqueue => %d, seenFormat=%q", rec.Code, seenFormat)
	}

	// Missing :id path parameter on GET and DELETE returns 400.
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		miss := httptest.NewRecorder()
		mreq := httptest.NewRequest(method, "/render/jobs", nil)
		mreq.Header.Set("X-Actor", "owner-1")
		handler.ServeHTTP(miss, mreq)
		if miss.Code != http.StatusBadRequest || !strings.Contains(miss.Body.String(), "Missing :id path parameter") {
			t.Fatalf("%s /render/jobs => %d %s", method, miss.Code, miss.Body.String())
		}
	}
}

type failingVideoQueue struct {
	queue.Queue
}

func (failingVideoQueue) Send(context.Context, queue.Message) (string, error) {
	return "", errors.New("queue unavailable")
}

func TestVideoJobsDispatchFailureAndCapacity(t *testing.T) {
	renderer, err := Open(Config{MediaRoot: t.TempDir(), OutputRoot: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	provider := &memory.Provider{}
	q, err := provider.Queue(t.Context(), "go-video-fail")
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, failingVideoQueue{q})
	if err != nil {
		t.Fatal(err)
	}
	tl := Timeline{Duration: 1, Resolution: Resolution{96, 64}, FPS: 0.5, Tracks: []Track{}}
	if _, err := jobs.Enqueue(t.Context(), "owner-1", tl, Options{}); !errors.Is(err, ErrDispatch) {
		t.Fatalf("failed dispatch returned %v, want ErrDispatch", err)
	}
	if len(jobs.jobs) != 0 {
		t.Fatalf("failed dispatch leaked %d job record(s)", len(jobs.jobs))
	}

	// Capacity eviction protects active cancelling jobs and reclaims finished jobs.
	okJobs, _ := videoJobs(t)
	now := time.Now().UTC()
	for i := range 1024 {
		id := fmt.Sprintf("vrj_fill_%04d", i)
		okJobs.jobs[id] = &jobRecord{owner: "owner-1", status: Status{Status: Queued}}
	}
	// Mark one finished but still cancelling (cancel != nil): must NOT be evicted.
	okJobs.jobs["vrj_fill_0000"].status = Status{Status: Cancelled, FinishedAt: now.Add(-time.Minute)}
	okJobs.jobs["vrj_fill_0000"].cancel = func() {}
	if _, err := okJobs.Enqueue(t.Context(), "owner-1", tl, Options{}); !errors.Is(err, ErrDispatch) {
		t.Fatalf("evicted an active cancelling job: %v", err)
	}
	// Once cancel completes (cancel == nil), slot is reclaimed.
	okJobs.jobs["vrj_fill_0000"].cancel = nil
	if _, err := okJobs.Enqueue(t.Context(), "owner-1", tl, Options{}); err != nil {
		t.Fatalf("did not reclaim finished slot: %v", err)
	}
	if _, found := okJobs.Status("owner-1", "vrj_fill_0000"); found {
		t.Fatal("evicted job remained present")
	}

	// ParseFFmpegProgressSeconds matches TS parseFfmpegProgressSeconds.
	if sec, ok := ParseFFmpegProgressSeconds("frame=10 time=00:00:01.25 bitrate=100k\nframe=20 time=01:02:03.50 speed=1x"); !ok || math.Abs(sec-3723.5) > 1e-9 {
		t.Fatalf("ParseFFmpegProgressSeconds = %v, %v; want 3723.5, true", sec, ok)
	}
	if _, ok := ParseFFmpegProgressSeconds("no progress here"); ok {
		t.Fatal("ParseFFmpegProgressSeconds matched text without time=")
	}
}

func TestVideoStubFFmpegCompositionAndRemote(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("/bin/sh is required for stub ffmpeg/ffprobe executables")
	}
	media, output := t.TempDir(), t.TempDir()
	localClip := filepath.Join(media, "local.mp4")
	if err := os.WriteFile(localClip, []byte("0123456789abcdef"), 0600); err != nil {
		t.Fatal(err)
	}

	fakeProbe := filepath.Join(t.TempDir(), "fake-ffprobe")
	if err := os.WriteFile(fakeProbe, []byte("#!/bin/sh\nprintf '{\"streams\":[{\"codec_type\":\"video\"},{\"codec_type\":\"audio\"}]}'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	argsLog := filepath.Join(t.TempDir(), "ffmpeg-args.txt")
	fakeFFmpeg := filepath.Join(t.TempDir(), "fake-ffmpeg")
	ffmpegScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$@" > %q
printf 'out_time_us=500000\nprogress=continue\nout_time_us=900000\nprogress=end\n'
for last; do :; done
printf '\x00\x00\x00\x0cftypisom' > "$last"
`, argsLog)
	if err := os.WriteFile(fakeFFmpeg, []byte(ffmpegScript), 0700); err != nil {
		t.Fatal(err)
	}

	var remoteHits atomic.Int32
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		remoteHits.Add(1)
		if r.URL.Path != "/remote.mp4" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte("remote-video-payload"))
	}))
	defer stub.Close()

	renderer, err := Open(Config{
		MediaRoot:  media,
		OutputRoot: output,
		FFmpeg:     fakeFFmpeg,
		FFprobe:    fakeProbe,
		OpenRemote: func(ctx context.Context, target *url.URL) (io.ReadCloser, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
			if err != nil {
				return nil, err
			}
			resp, err := stub.Client().Do(req)
			if err != nil {
				return nil, err
			}
			if resp.StatusCode != http.StatusOK {
				_ = resp.Body.Close()
				return nil, ErrPath
			}
			return resp.Body, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	provider := &memory.Provider{}
	q, err := provider.Queue(t.Context(), "go-video-stub")
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, q)
	if err != nil {
		t.Fatal(err)
	}

	crf := 28
	vol := 0.75
	tl := Timeline{
		Duration:   1.0,
		Resolution: Resolution{128, 72},
		FPS:        24,
		Background: "#112233",
		Tracks: []Track{
			{
				ID:   "v1",
				Kind: "video",
				Clips: []Clip{
					{ID: "c2", Source: stub.URL + "/remote.mp4", Start: 0.5, Duration: 0.5},
					{ID: "c1", Source: "local.mp4", Start: 0, Duration: 0.5, Volume: &vol},
				},
				Effects: []Effect{
					{ID: "e1", Kind: "fade-in", Start: 0, Duration: 0.25},
					{ID: "e2", Kind: "fade-out", Start: 0.75, Duration: 0.25},
					{ID: "e3", Kind: "crop", Start: 0, Duration: 1, Params: map[string]float64{"width": 64, "height": 48, "x": 4, "y": 4}},
					{ID: "e4", Kind: "scale", Start: 0, Duration: 1, Params: map[string]float64{"width": 128, "height": 72}},
					{ID: "e5", Kind: "volume", Start: 0, Duration: 1, Params: map[string]float64{"level": 0.5}},
				},
			},
		},
	}

	// Remote source refused without AllowRemoteSources.
	if _, err := jobs.Enqueue(t.Context(), "owner-1", tl, Options{Format: WebM, CRF: &crf}); !errors.Is(err, ErrPath) {
		t.Fatalf("untrusted remote enqueue returned %v", err)
	}

	queued, err := jobs.Enqueue(t.Context(), "owner-1", tl, Options{Format: WebM, CRF: &crf, AllowRemoteSources: true})
	if err != nil || remoteHits.Load() != 0 {
		t.Fatalf("trusted remote enqueue = %v, hits=%d", err, remoteHits.Load())
	}
	deliveries, err := q.Receive(t.Context(), queue.ReceiveOptions{Limit: 1})
	if err != nil || len(deliveries) != 1 {
		t.Fatalf("receive failed: %v", err)
	}
	if err := jobs.Process(t.Context(), deliveries[0].Message()); err != nil {
		t.Fatal(err)
	}
	status, found := jobs.Status("owner-1", queued.ID)
	if !found || status.Status != Completed || status.Progress == nil || *status.Progress != 1 || !strings.HasSuffix(status.OutputURL, ".webm") || remoteHits.Load() != 1 {
		t.Fatalf("stub video job status = %+v, hits=%d", status, remoteHits.Load())
	}
	// Cancel on already-completed job leaves it Completed.
	afterCancel, ok := jobs.Cancel("owner-1", queued.ID)
	if !ok || afterCancel.Status != Completed {
		t.Fatalf("cancel on completed job returned %+v, %v", afterCancel, ok)
	}
	// Duplicate delivery is idempotent.
	if err := jobs.Process(t.Context(), deliveries[0].Message()); err != nil || remoteHits.Load() != 1 {
		t.Fatalf("duplicate delivery re-ran job: err=%v hits=%d", err, remoteHits.Load())
	}

	logged, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	argv := string(logged)
	for _, want := range []string{"-c:v", "libvpx-vp9", "-crf", "28", "-b:v", "0", "libopus", "fade=t=in:st=0:d=0.25", "crop=64:48:4:4", "scale=128:72", "volume=0.5"} {
		if !strings.Contains(argv, want) {
			t.Fatalf("fake ffmpeg argv missing %q:\n%s", want, argv)
		}
	}
}
