package hls_test

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/mediastreaming/hls"
	"github.com/molecule-dev/molecule/go/core/mediastreaming"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestPlaylistContract(t *testing.T) {
	var registry bond.Registry
	if _, err := mediastreaming.GenerateManifest(&registry, nil, mediastreaming.StreamOptions{}); !errors.Is(err, mediastreaming.ErrUnbonded) {
		t.Fatalf("unbonded error = %v", err)
	}
	segments := []mediastreaming.Segment{{Index: 0, Duration: 1.5, URI: "part.ts"}}
	const want = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1.500000,\npart.ts\n#EXT-X-ENDLIST\n"
	if got, err := hls.GenerateMediaPlaylist(segments, hls.PlaylistOptions{}); err != nil || got != want {
		t.Fatalf("playlist = %q, %v", got, err)
	}
	segments[0].URI = "first.ts\nsecond.ts"
	if _, err := hls.GenerateMediaPlaylist(segments, hls.PlaylistOptions{}); err == nil {
		t.Fatal("multiline segment URI accepted")
	}
}

func TestFFmpegHLSLive(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		if os.Getenv("MOLECULE_TEST_FFMPEG") != "" {
			t.Fatal("FFmpeg is required for the live HLS check")
		}
		t.Skip("FFmpeg is unavailable")
	}
	fixture := syntheticVideo(t, ffmpeg, "2.2")
	input, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	config := hls.Config{FFmpegPath: ffmpeg, OutputBasePath: base, SegmentDuration: 1, MaxInputBytes: int64(len(input))}
	provider, err := hls.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	var registry bond.Registry
	if err := mediastreaming.SetProvider(&registry, provider); err != nil || !mediastreaming.HasProvider(&registry) {
		t.Fatalf("bind HLS provider: %v", err)
	}
	ctx := t.Context()
	if _, err := mediastreaming.CreateStream(ctx, &registry, mediastreaming.Input{Reader: bytes.NewReader(append(bytes.Clone(input), 0))}, mediastreaming.StreamOptions{}); !errors.Is(err, hls.ErrSize) {
		t.Fatalf("oversize input error = %v", err)
	}
	if entries, err := os.ReadDir(base); err != nil || len(entries) != 0 {
		t.Fatalf("failed input left staged files: %v %v", entries, err)
	}
	manifest, err := mediastreaming.CreateStream(ctx, &registry, mediastreaming.Input{Reader: bytes.NewReader(input)}, mediastreaming.StreamOptions{})
	if err != nil || manifest.Protocol != mediastreaming.HLS || manifest.Duration != 3 || len(manifest.Segments) != 3 || manifest.Segments[2].Duration != 1 {
		t.Fatalf("stream manifest = %+v, %v", manifest, err)
	}
	if playlist, err := mediastreaming.GenerateManifest(&registry, manifest.Segments, mediastreaming.StreamOptions{}); err != nil || strings.Count(playlist, "#EXTINF:1.000000,") != 3 {
		t.Fatalf("provider playlist = %q, %v", playlist, err)
	}
	manifestPath := filepath.Join(base, manifest.ID, "index.m3u8")
	if encoded, err := os.ReadFile(manifestPath); err != nil || !bytes.Contains(encoded, []byte("#EXTINF:0.200000,")) {
		t.Fatal("the physical HLS playlist lost the shorter final segment")
	}
	decode(t, ffmpeg, manifestPath)
	if _, err := os.Stat(filepath.Join(base, manifest.ID, "input.media")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("staged input survived publication: %v", err)
	}
	segment, err := mediastreaming.GetSegment(ctx, &registry, manifest.ID, 0)
	if err != nil || len(segment) < 188 || segment[0] != 0x47 {
		t.Fatalf("MPEG-TS segment length = %d, %v", len(segment), err)
	}
	reopened, err := hls.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if got, err := reopened.GetSegment(ctx, manifest.ID, 0); err != nil || !bytes.Equal(got, segment) {
		t.Fatalf("persisted segment length = %d, %v", len(got), err)
	}
	profiles := []mediastreaming.Profile{
		{Name: "low", Width: 32, Height: 24, VideoBitrate: 60_000, AudioBitrate: 24_000},
		{Name: "high", Width: 64, Height: 48, VideoBitrate: 120_000, AudioBitrate: 48_000, Codec: "h264"},
	}
	result, err := mediastreaming.Transcode(ctx, &registry, mediastreaming.Input{Path: fixture}, profiles)
	if err != nil || len(result.Variants) != 2 {
		t.Fatalf("transcode = %+v, %v", result, err)
	}
	master, err := os.ReadFile(filepath.Join(base, result.ID, "master.m3u8"))
	if err != nil || !strings.Contains(string(master), "RESOLUTION=32x24") || !strings.Contains(string(master), "RESOLUTION=64x48") {
		t.Fatalf("adaptive manifest = %s, %v", master, err)
	}
	for _, variant := range result.Variants {
		if !strings.Contains(string(master), variant.URI) {
			t.Fatalf("master playlist missing %q", variant.URI)
		}
		decode(t, ffmpeg, filepath.Join(base, result.ID, variant.Profile, "index.m3u8"))
	}
}

func syntheticVideo(t *testing.T, ffmpeg, duration string) string {
	t.Helper()
	fixture := filepath.Join(t.TempDir(), "go-video.mp4")
	if output, err := exec.CommandContext(t.Context(), ffmpeg, "-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=64x48:rate=10", "-c:v", "libx264", "-g", "10", "-sc_threshold", "0",
		"-pix_fmt", "yuv420p", "-preset", "ultrafast", "-threads", "1", "-t", duration, fixture).CombinedOutput(); err != nil {
		t.Fatalf("generate test video: %v\n%s", err, output)
	}
	return fixture
}

func decode(t *testing.T, ffmpeg, path string) {
	t.Helper()
	if output, err := exec.CommandContext(t.Context(), ffmpeg, "-hide_banner", "-loglevel", "error", "-xerror",
		"-i", path, "-f", "null", "-").CombinedOutput(); err != nil {
		t.Fatalf("decode generated playlist: %v\n%s", err, output)
	}
}
