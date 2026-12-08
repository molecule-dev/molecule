package videorender

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestVideoOptionsAndScopedPaths(t *testing.T) {
	media, output := t.TempDir(), t.TempDir()
	outside := filepath.Join(t.TempDir(), "go-outside.mp4")
	if err := os.WriteFile(outside, []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(media, "go-link.mp4")); err != nil {
		t.Fatal(err)
	}
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	timeline := Timeline{Duration: 1, Resolution: Resolution{96, 64}, Tracks: []Track{{ID: "go-video", Kind: "video", Clips: []Clip{{ID: "go-clip", Duration: 1}}}}}
	for _, source := range []string{"../go-outside.mp4", "https://example.invalid/public.mp4", "go-link.mp4", outside, "-go-clip.mp4"} {
		timeline.Tracks[0].Clips[0].Source = source
		if _, err := renderer.Render(t.Context(), timeline, Options{OutputPath: "go-file.mp4"}); !errors.Is(err, ErrPath) {
			t.Errorf("unscoped source %q: %v", source, err)
		}
	}
	if _, err := renderer.Render(t.Context(), timeline, Options{OutputPath: "../go-file.mp4"}); !errors.Is(err, ErrPath) {
		t.Fatalf("unscoped destination: %v", err)
	}
	invalidSize := Resolution{95, 64}
	if _, err := renderer.Render(t.Context(), timeline, Options{Resolution: &invalidSize, OutputPath: "go-file.mp4"}); !errors.Is(err, ErrTimeline) {
		t.Fatalf("odd dimensions: %v", err)
	}
	for _, effect := range []Effect{{Kind: "user-expression", Duration: 1}, {Kind: "crop", Duration: 1, Params: map[string]float64{"width": 3, "height": 8}},
		{Kind: "volume", Duration: 1, Params: map[string]float64{"level": 9}}} {
		if err := validateEffect(effect); !errors.Is(err, ErrTimeline) {
			t.Errorf("invalid effect %q: %v", effect.Kind, err)
		}
	}
}

func TestVideoFFmpegCompositionLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("MOLECULE_TEST_FFMPEG is not configured")
	}
	media, output := t.TempDir(), t.TempDir()
	for _, fixture := range []struct{ name, filter string }{{"go-red.mp4", "color=red:s=96x64:r=20:d=1"}, {"go-blue.mp4", "color=blue:s=96x64:r=20:d=1"}} {
		command := exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", fixture.filter,
			"-c:v", "libx264", "-threads", "1", filepath.Join(media, fixture.name))
		if result, err := command.CombinedOutput(); err != nil {
			t.Fatalf("generate video fixture: %v %s", err, result)
		}
	}
	audio := exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", filepath.Join(media, "go-tone.wav"))
	if result, err := audio.CombinedOutput(); err != nil {
		t.Fatalf("generate audio fixture: %v %s", err, result)
	}
	level := 0.5
	timeline := Timeline{Duration: 1.4, Resolution: Resolution{96, 64}, FPS: 20, Background: "#000000", Tracks: []Track{
		{ID: "go-bottom", Kind: "video", Clips: []Clip{{ID: "go-red", Source: "go-red.mp4", Duration: 0.85}}},
		{ID: "go-top", Kind: "video", Clips: []Clip{{ID: "go-blue", Source: "go-blue.mp4", Start: 0.5, Duration: 0.6, SourceStart: 0.1}}},
		{ID: "go-sound", Kind: "audio", Clips: []Clip{{ID: "go-tone", Source: "go-tone.wav", Start: 0.25, Duration: 0.9, Volume: &level}},
			Effects: []Effect{{ID: "go-lower", Kind: "volume", Start: 0.3, Duration: 0.4, Params: map[string]float64{"level": 0.8}}}},
	}}
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	for _, format := range []Format{MP4, WebM} {
		path, err := renderer.Render(t.Context(), timeline, Options{Format: format, OutputPath: "go-mix." + string(format)})
		if err != nil {
			t.Fatalf("render %s: %v", format, err)
		}
		catalog, err := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", path).Output()
		if err != nil || !bytes.Contains(catalog, []byte("video")) || !bytes.Contains(catalog, []byte("audio")) {
			t.Fatalf("%s dropped video or audio: %v", format, err)
		}
		for _, frame := range []struct {
			at      string
			channel int
		}{{"0.20", 0}, {"0.65", 2}, {"1.25", -1}} {
			pixels, err := exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1", "-ss", frame.at,
				"-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-threads", "1", "pipe:1").Output()
			if err != nil || len(pixels) != 96*64*3 {
				t.Fatalf("decode %s frame %s: %v", format, frame.at, err)
			}
			for i, value := range pixels[3*(32*96+48) : 3*(32*96+48)+3] {
				if i == frame.channel && value < 180 || i != frame.channel && value > 80 {
					t.Fatalf("%s has unexpected overlay color at %s", format, frame.at)
				}
			}
		}
		if _, err := renderer.Render(t.Context(), timeline, Options{Format: format, OutputPath: path}); !errors.Is(err, ErrPath) {
			t.Fatalf("a repeated output should preserve prior data: %v", err)
		}
	}
}
