package audiorender

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func TestAudioRenderArgvConfinement(t *testing.T) {
	media, output := t.TempDir(), t.TempDir()
	source := writeTone(t, media)
	app, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(output, "go-mix.wav")
	options := Options{Format: WAV, SampleRate: 8000}
	session := Session{Duration: .25, Channels: []Channel{{ID: "go-track", Pan: -1,
		Clips:   []Clip{{AudioURL: filepath.Base(source), StartTime: .1, Duration: .08, SourceOffset: .02}},
		Effects: []Effect{{Kind: "lowpass", Params: map[string]any{"frequency": 2200}}, {Kind: "future-effect", Params: map[string]any{"placeholder": true}}}}}}
	command, err := app.Build(session, options, name)
	if err != nil || !slices.Contains(command.Args, "file") || !slices.Contains(command.Args, source) ||
		!strings.Contains(command.FilterGraph, "adelay=800S:all=1") || !strings.Contains(command.FilterGraph, "lowpass=f=2200") ||
		!strings.Contains(command.FilterGraph, "atrim=start=0.02:end=0.1") || strings.Contains(command.FilterGraph, "future-effect") {
		t.Fatalf("the command lost sample timing, effects, or path policy: %v", err)
	}
	outside := filepath.Join(t.TempDir(), "go-elsewhere.wav")
	if err := os.WriteFile(outside, []byte("fixture"), 0600); err != nil {
		t.Fatal("could not create an out-of-scope audio fixture")
	}
	link := filepath.Join(media, "go-alias.wav")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal("could not create the symlink fixture")
	}
	for _, candidate := range []string{outside, link, "../go-elsewhere.wav", "https://go-example.test/go-tone.wav"} {
		session.Channels[0].Clips[0].AudioURL = candidate
		if _, err := app.Build(session, options, name); !errors.Is(err, ErrPath) {
			t.Fatalf("unapproved audio source returned %v", err)
		}
	}
	session.Channels[0].Clips[0].AudioURL = source
	session.Channels[0].Effects[0].Params["frequency"] = "invalid filter value"
	if _, err := app.Build(session, options, name); !errors.Is(err, ErrOptions) {
		t.Fatalf("untyped effect parameter returned %v", err)
	}
	for _, value := range []string{"4dB;[out]", "+Inf dB", "NaNdB", "80dB"} {
		session.Channels[0].Effects = []Effect{{Kind: "gain", Params: map[string]any{"gain": value}}}
		if _, err := app.Build(session, options, name); !errors.Is(err, ErrOptions) {
			t.Error("an unsafe decibel gain reached the filter graph")
		}
	}
}

func TestAudioRenderFFmpegFormatsAndTimeline(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("set MOLECULE_TEST_FFMPEG=1 to verify with local FFmpeg")
	}
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Fatal("required FFmpeg is unavailable")
	}
	media, output := t.TempDir(), t.TempDir()
	source := writeTone(t, media)
	app, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	session := Session{Duration: .30, Channels: []Channel{{ID: "go-unmuted", Pan: -1,
		Clips: []Clip{{AudioURL: source, Duration: .08, StartTime: .10, SourceOffset: .02}}},
		{ID: "go-muted", Muted: true, Clips: []Clip{{AudioURL: source, Duration: .2}}}}}
	path, err := app.Render(t.Context(), session, Options{Format: WAV, SampleRate: 8000, OutputPath: "go-rendered.wav"})
	if err != nil {
		t.Fatalf("FFmpeg did not render the isolated mix: %v", err)
	}
	files, err := os.ReadDir(output)
	if err != nil || len(files) != 1 || files[0].Name() != "go-rendered.wav" {
		t.Fatal("render scratch was not removed after publication")
	}
	payload, err := os.ReadFile(path)
	if err != nil {
		t.Fatal("could not read the generated WAV")
	}
	data := wavChunk(t, payload, "data")
	if len(data) != 2400*4 {
		t.Fatalf("incorrect duration or stereo sample layout: %d bytes", len(data))
	}
	var heard bool
	for sample := range len(data) / 4 {
		left := int16(binary.LittleEndian.Uint16(data[sample*4:]))
		right := int16(binary.LittleEndian.Uint16(data[sample*4+2:]))
		if right != 0 || (sample < 800 || sample >= 1440) && left != 0 {
			t.Fatal("audio leaked outside the requested timeline or into the right channel")
		}
		heard = heard || left != 0
	}
	if !heard {
		t.Fatal("the positioned clip did not survive mixdown")
	}
	if _, err := app.Render(t.Context(), session, Options{Format: WAV, SampleRate: 8000, OutputPath: "go-rendered.wav"}); !errors.Is(err, ErrRender) {
		t.Fatalf("an existing result was overwritten: %v", err)
	}
	for _, format := range []Format{MP3, FLAC} {
		name, err := app.Render(t.Context(), Session{Duration: .15}, Options{Format: format})
		if err != nil || filepath.Ext(name) != "."+string(format) {
			t.Fatalf("could not render a silent %s: %v", format, err)
		}
		bytes, err := os.ReadFile(name)
		if err != nil || len(bytes) < 100 || format == FLAC && string(bytes[:4]) != "fLaC" || format == MP3 && string(bytes[:3]) != "ID3" {
			t.Fatalf("the generated %s had invalid container metadata", format)
		}
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := app.Render(cancelled, session, Options{Format: WAV}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled FFmpeg render returned %v", err)
	}
}

func TestAudioQueuedWorkerAndCancellation(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("set MOLECULE_TEST_FFMPEG=1 to exercise the local audio worker")
	}
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-audio-jobs", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	media, output := t.TempDir(), t.TempDir()
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, handle)
	if err != nil {
		t.Fatal(err)
	}
	cancelled, err := jobs.Enqueue(t.Context(), Session{Duration: .03}, Options{Format: WAV})
	if err != nil || cancelled.Status != Queued || !jobs.Cancel(cancelled.ID) {
		t.Fatal("queued render was not cancellable")
	}
	source := writeTone(t, media)
	session := Session{Duration: .13, Channels: []Channel{{ID: "go-one", Clips: []Clip{{AudioURL: source, Duration: .12}}}}}
	queued, err := jobs.Enqueue(t.Context(), session, Options{Format: WAV, SampleRate: 8000})
	if err != nil || queued.Status != Queued || queued.QueueName != "go-audio-jobs" || queued.Session.Duration != session.Duration {
		t.Fatal("queue did not return a complete queued job descriptor")
	}
	queued.Session.Channels[0].Clips[0].AudioURL = "go-missing.wav"
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	worker := make(chan error, 1)
	go func() { worker <- jobs.RunWorker(ctx) }()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for ctx.Err() == nil {
		state, found := jobs.Status(queued.ID)
		if !found || state.Status == Failed {
			t.Fatal("valid queued render failed")
		}
		if state.Status == Completed {
			if state.StartedAt.IsZero() || state.FinishedAt.Before(state.StartedAt) || jobs.Cancel(queued.ID) {
				t.Fatal("a completed job lost its timestamps or allowed cancellation")
			}
			break
		}
		select {
		case <-ctx.Done():
		case <-tick.C:
		}
	}
	if completed, _ := jobs.Status(queued.ID); completed.Status != Completed {
		t.Fatal("audio worker did not finish the queued render")
	}
	if early, _ := jobs.Status(cancelled.ID); early.Status != Cancelled || !early.StartedAt.IsZero() {
		t.Fatal("a cancelled queued render entered processing")
	}
	if err := jobs.Process(t.Context(), queue.Message{Body: []byte(`{"jobId":"` + queued.ID + `"}`)}); err != nil {
		t.Fatal("a duplicate delivery should leave the terminal result untouched")
	}
	files, err := os.ReadDir(output)
	if err != nil || len(files) != 1 || files[0].Name() != filepath.Base(queued.OutputPath) {
		t.Fatal("worker rendered more than the single authorized output")
	}
	cancel()
	if err := <-worker; !errors.Is(err, context.Canceled) {
		t.Fatalf("worker shutdown did not respect the context: %v", err)
	}
}

func TestAudioQueuedRemoteMediaRequiresTrustedOptions(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("set MOLECULE_TEST_FFMPEG=1 to verify remote media with local FFmpeg")
	}
	media, output := t.TempDir(), t.TempDir()
	tone, err := os.ReadFile(writeTone(t, media))
	if err != nil {
		t.Fatal(err)
	}
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/go-tone.wav" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(tone)
	}))
	defer server.Close()
	config := Config{MediaRoot: media, OutputRoot: output, MaxRemoteBytes: int64(len(tone)),
		OpenRemote: func(ctx context.Context, target *url.URL) (io.ReadCloser, error) {
			if target.String() != server.URL+"/go-tone.wav" {
				return nil, ErrPath
			}
			request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
			if err != nil {
				return nil, err
			}
			response, err := server.Client().Do(request)
			if err != nil {
				return nil, err
			}
			if response.StatusCode != http.StatusOK {
				_ = response.Body.Close()
				return nil, ErrPath
			}
			return response.Body, nil
		}}
	renderer, err := Open(config)
	if err != nil {
		t.Fatal(err)
	}
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-remote-audio-jobs", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, handle)
	if err != nil {
		t.Fatal(err)
	}
	target := server.URL + "/go-tone.wav"
	session := Session{Duration: .13, Channels: []Channel{{ID: "go-remote", Clips: []Clip{{AudioURL: target, Duration: .12}}}}}
	options := Options{Format: WAV, SampleRate: 8000}
	if _, err := jobs.Enqueue(t.Context(), session, options); !errors.Is(err, ErrPath) {
		t.Fatalf("default options accepted remote audio: %v", err)
	}
	routes, err := NewHTTP(jobs, RouteOptions{Authorize: func(*http.Request) (string, bool) { return "go-owner", true }})
	if err != nil {
		t.Fatal(err)
	}
	request := fmt.Sprintf(`{"session":{"duration":0.13,"channels":[{"id":"go-remote","clips":[{"audioUrl":%q,"duration":0.12}]}]},"options":{"allowRemoteSources":true}}`, target)
	response := httptest.NewRecorder()
	routes.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/render/audio", strings.NewReader(request)))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("HTTP could opt in to remote audio: status %d", response.Code)
	}
	options.AllowRemoteSources = true
	queued, err := jobs.Enqueue(t.Context(), session, options)
	if err != nil || requests.Load() != 0 {
		t.Fatalf("queue did not validate without I/O: %v", err)
	}
	deliveries, err := handle.Receive(t.Context(), queue.ReceiveOptions{Limit: 1})
	if err != nil || len(deliveries) != 1 {
		t.Fatalf("queue did not provide the render message: %v", err)
	}
	if err := jobs.Process(t.Context(), deliveries[0].Message()); err != nil {
		t.Fatal(err)
	}
	state, _ := jobs.Status(queued.ID)
	if state.Status != Completed || requests.Load() != 1 {
		t.Fatalf("authorized queue render was not completed: %s", state.Status)
	}
	data, err := os.ReadFile(state.OutputPath)
	if err != nil || len(wavChunk(t, data, "data")) != 1040*4 {
		t.Fatalf("remote audio did not render the requested track: %v", err)
	}
	config.MaxRemoteBytes--
	bounded, err := Open(config)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bounded.Render(t.Context(), session, options); !errors.Is(err, ErrPath) {
		t.Fatalf("oversized remote input was not rejected: %v", err)
	}
	if files, err := os.ReadDir(output); err != nil || len(files) != 1 || files[0].Name() != filepath.Base(state.OutputPath) {
		t.Fatal("the denied render left scratch files or public results")
	}
}

func TestAudioStagedOutputRemainsPrivateUntilPublication(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("set MOLECULE_TEST_FFMPEG=1 to exercise staged audio publication")
	}
	output := t.TempDir()
	renderer, err := Open(Config{MediaRoot: t.TempDir(), OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(output, "go-ready.wav")
	staged, err := renderer.stage(t.Context(), Session{Duration: .03}, Options{Format: WAV, OutputPath: name})
	if err != nil {
		t.Fatal(err)
	}
	defer staged.discard()
	if _, err := os.Stat(name); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("an encoded file was visible at the final path before publication")
	}
	if err := staged.publish(); err != nil {
		t.Fatal(err)
	}
	if err := staged.publish(); !errors.Is(err, ErrRender) {
		t.Fatal("publication did not protect the file already at the destination")
	}
	if contents, err := os.ReadFile(name); err != nil || len(contents) < 12 || string(contents[:4]) != "RIFF" || string(contents[8:12]) != "WAVE" {
		t.Fatal("publication did not expose the complete WAV file")
	}
	staged.discard()
	if _, err := os.Stat(staged.work); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the complete render retained its private working directory")
	}
}

func writeTone(t *testing.T, root string) string {
	t.Helper()
	const samples = 2000
	wave := make([]byte, 44+samples*2)
	copy(wave[:4], "RIFF")
	binary.LittleEndian.PutUint32(wave[4:8], uint32(len(wave)-8))
	copy(wave[8:16], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wave[16:20], 16)
	binary.LittleEndian.PutUint16(wave[20:22], 1)
	binary.LittleEndian.PutUint16(wave[22:24], 1)
	binary.LittleEndian.PutUint32(wave[24:28], 8000)
	binary.LittleEndian.PutUint32(wave[28:32], 16000)
	binary.LittleEndian.PutUint16(wave[32:34], 2)
	binary.LittleEndian.PutUint16(wave[34:36], 16)
	copy(wave[36:40], "data")
	binary.LittleEndian.PutUint32(wave[40:44], samples*2)
	for index := range samples {
		recorded := int16(14000 * math.Sin(2*math.Pi*200*float64(index)/8000))
		binary.LittleEndian.PutUint16(wave[44+index*2:], uint16(recorded))
	}
	name := filepath.Join(root, "go-tone.wav")
	if err := os.WriteFile(name, wave, 0600); err != nil {
		t.Fatal("could not write the isolated audio fixture")
	}
	return name
}

func wavChunk(t *testing.T, waveform []byte, wanted string) []byte {
	t.Helper()
	if len(waveform) < 12 || string(waveform[:4]) != "RIFF" || string(waveform[8:12]) != "WAVE" {
		t.Fatal("invalid WAV header")
	}
	for offset := 12; offset+8 < len(waveform); {
		identifier := string(waveform[offset : offset+4])
		size := int(binary.LittleEndian.Uint32(waveform[offset+4 : offset+8]))
		if size < 0 || offset+8+size > len(waveform) {
			t.Fatal("invalid WAV chunk length")
		}
		if wanted == identifier {
			return waveform[offset+8 : offset+8+size]
		}
		offset += 8 + size + size%2
	}
	t.Fatal("requested WAV chunk was missing")
	return nil
}
