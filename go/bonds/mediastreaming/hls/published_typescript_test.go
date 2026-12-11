package hls_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/mediastreaming/hls"
	"github.com/molecule-dev/molecule/go/core/mediastreaming"
)

func TestHLSSharedPublishedTypeScriptStreams(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_HLS_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned published HLS provider")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil || !filepath.IsAbs(modules) {
		t.Fatal("the published HLS contract requires local FFmpeg and an absolute fixture directory")
	}
	video := syntheticVideo(t, ffmpeg, "2.2")
	audio := filepath.Join(t.TempDir(), "go-sine.aac")
	if err := exec.CommandContext(t.Context(), ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi",
		"-i", "sine=frequency=440:sample_rate=44100", "-t", "1.3", "-c:a", "aac", "-f", "adts", audio).Run(); err != nil {
		t.Fatal("could not generate the synthetic AAC input")
	}
	base := t.TempDir()
	provider, err := hls.Open(hls.Config{FFmpegPath: ffmpeg, OutputBasePath: base, SegmentDuration: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	ctx := t.Context()
	manifest, err := provider.CreateStream(ctx, mediastreaming.Input{Path: video}, mediastreaming.StreamOptions{})
	if err != nil || len(manifest.Segments) != 3 || manifest.Duration != 3 {
		t.Fatal("native FFmpeg did not publish the complete synthetic stream")
	}
	segment, err := provider.GetSegment(ctx, manifest.ID, 0)
	if err != nil || len(segment) < 188 || segment[0] != 0x47 {
		t.Fatal("native FFmpeg did not publish an MPEG transport stream")
	}
	segmentHash := sha256.Sum256(segment)
	manifestInput, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedHLS, ffmpeg, video, audio, base, hex.EncodeToString(segmentHash[:]))
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(manifestInput)
	output, err := command.Output()
	var reference struct {
		Manifest       mediastreaming.Manifest
		Audio          mediastreaming.Manifest
		Variants       []mediastreaming.Variant
		MasterPlaylist string
		MediaPlaylist  string
		CustomMedia    string
		EventPlaylist  string
		SegmentHash    string
		PathComponents []bool
		SegmentIndexes []bool
		OutputPaths    []bool
	}
	if err != nil || json.Unmarshal(output, &reference) != nil {
		t.Fatal("the published TypeScript FFmpeg streaming contract did not complete")
	}
	nativeAudio, err := provider.CreateStream(ctx, mediastreaming.Input{Path: audio}, mediastreaming.StreamOptions{})
	if err != nil || nativeAudio.Protocol != reference.Audio.Protocol || nativeAudio.Duration != reference.Audio.Duration ||
		len(nativeAudio.Segments) != len(reference.Audio.Segments) || len(nativeAudio.Segments) == 0 {
		t.Fatal("Go and TypeScript did not both publish the synthetic AAC audio stream")
	}
	decode(t, ffmpeg, filepath.Join(base, nativeAudio.ID, "index.m3u8"))
	decode(t, ffmpeg, filepath.Join(base, reference.Audio.ID, "index.m3u8"))
	components := []string{"go-stream", "go.segment_1", "", ".", "..", "go stream", "nested/stream"}
	indexes := []int{0, 1, 100_000, -1}
	paths := []string{".", "go-segments", "../go-sibling", filepath.Join(base, "go-absolute"), base + "-sibling"}
	if len(reference.PathComponents) != len(components) || len(reference.SegmentIndexes) != len(indexes) || len(reference.OutputPaths) != len(paths) {
		t.Fatal("the published HLS fixture did not cover the path validation helpers")
	}
	for i, component := range components {
		if (hls.ValidatePathComponent(component) == nil) != reference.PathComponents[i] {
			t.Fatalf("path component validation differs in case %d", i)
		}
	}
	for i, index := range indexes {
		if (hls.ValidateSegmentIndex(index) == nil) != reference.SegmentIndexes[i] {
			t.Fatalf("segment index validation differs in case %d", i)
		}
	}
	for i, path := range paths {
		if _, err := hls.ResolveWithinBase(base, path); (err == nil) != reference.OutputPaths[i] {
			t.Fatalf("output path validation differs in case %d", i)
		}
	}
	if reference.Manifest.ID == manifest.ID || reference.Manifest.Duration != manifest.Duration ||
		len(reference.Manifest.Segments) != len(manifest.Segments) || reference.Manifest.Protocol != manifest.Protocol {
		t.Fatal("the Go and TypeScript providers disagree on the synthetic stream metadata")
	}
	for index, segment := range manifest.Segments {
		other := reference.Manifest.Segments[index]
		if segment.Index != other.Index || segment.Duration != other.Duration || filepath.Base(segment.URI) != filepath.Base(other.URI) {
			t.Fatalf("Go and TypeScript disagree on segment %d metadata", index)
		}
	}
	media, err := provider.GenerateManifest(manifest.Segments, mediastreaming.StreamOptions{})
	if err != nil || media != reference.MediaPlaylist {
		t.Fatal("Go and TypeScript produced different VOD playlists from the same segment metadata")
	}
	customManifest, err := provider.GenerateManifest(manifest.Segments, mediastreaming.StreamOptions{
		SegmentDuration: 3, OutputPath: base + "-sibling",
	})
	if err != nil || customManifest != reference.CustomMedia {
		t.Fatal("standalone manifest generation differed with an overridden target duration")
	}
	event, err := hls.GenerateMediaPlaylist(manifest.Segments, hls.PlaylistOptions{
		Version: 7, PlaylistType: "event", MediaSequence: 40, TargetDuration: 3,
	})
	if err != nil || event != reference.EventPlaylist {
		t.Fatal("Go and TypeScript produced different event playlists with explicit options")
	}
	rgbProfile := mediastreaming.Profile{Name: "go-low", Width: 32, Height: 24, VideoBitrate: 60_000, AudioBitrate: 24_000, Codec: "libx264rgb"}
	adaptive, err := provider.Transcode(ctx, mediastreaming.Input{Path: video}, []mediastreaming.Profile{rgbProfile})
	if err != nil || len(adaptive.Variants) != 1 || len(reference.Variants) != 1 {
		t.Fatal("both providers must accept the installed FFmpeg RGB encoder")
	}
	nativeVariant, publishedVariant := adaptive.Variants[0], reference.Variants[0]
	if nativeVariant.Profile != publishedVariant.Profile || nativeVariant.Width != publishedVariant.Width ||
		nativeVariant.Height != publishedVariant.Height || nativeVariant.Bitrate != publishedVariant.Bitrate {
		t.Fatal("the two custom encoder variants carry different metadata")
	}
	decode(t, ffmpeg, filepath.Join(base, nativeVariant.URI))
	rgbProfile.Codec = "-f"
	if _, err := provider.Transcode(ctx, mediastreaming.Input{Path: video}, []mediastreaming.Profile{rgbProfile}); err == nil {
		t.Fatal("an FFmpeg option was accepted as an encoder name")
	}
	master, err := hls.GenerateMasterPlaylist(reference.Variants)
	if err != nil || master != reference.MasterPlaylist {
		t.Fatal("Go and TypeScript produced different adaptive playlists for the same variants")
	}
	typeScriptSegment, err := provider.GetSegment(ctx, reference.Manifest.ID, 0)
	actualHash := sha256.Sum256(typeScriptSegment)
	if err != nil || hex.EncodeToString(actualHash[:]) != reference.SegmentHash {
		t.Fatal("Go could not recover the exact original MPEG transport segment published by TypeScript")
	}
	override := filepath.Join(base, "go-segments")
	custom, err := provider.CreateStream(ctx, mediastreaming.Input{Path: video}, mediastreaming.StreamOptions{OutputPath: override})
	if err != nil {
		t.Fatal("Go could not write a stream to a configured directory inside the provider base")
	}
	other, err := provider.GetSegment(ctx, custom.ID, 0)
	if err != nil || !bytes.Equal(other, segment) {
		t.Fatal("Go could not find a segment written to the per-call output directory")
	}
	if _, err := provider.CreateStream(ctx, mediastreaming.Input{Path: video}, mediastreaming.StreamOptions{OutputPath: base + "-sibling"}); err == nil {
		t.Fatal("Go accepted an output directory outside the provider base")
	}
	if _, err := provider.GetSegment(ctx, "../go-other", 0); !errors.Is(err, hls.ErrSegment) {
		t.Fatal("Go accepted an invalid stream name")
	}
	decode(t, ffmpeg, filepath.Join(base, reference.Manifest.ID, "index.m3u8"))
	for _, variant := range reference.Variants {
		decode(t, ffmpeg, filepath.Join(base, variant.URI))
	}
}

const publishedHLS = `
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSafePathComponent, assertSegmentIndex, createProvider, generateMediaPlaylist, resolveWithinBase } from '@molecule/api-media-streaming-hls'
const [ffmpegPath, video, audio, outputBasePath, goDigest] = process.argv.slice(1)
const native = JSON.parse(readFileSync(0, 'utf8'))
const provider = createProvider({ ffmpegPath, outputBasePath, segmentDuration: 1 })
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
assert.equal(digest(await provider.getSegment(native.id, 0)), goDigest)
const manifest = await provider.createStream(await readFileSync(video))
const audioManifest = await provider.createStream(audio)
const reopened = createProvider({ ffmpegPath, outputBasePath, segmentDuration: 1 })
const fromDisk = await reopened.getSegment(manifest.id, 0)
assert.deepEqual(fromDisk, await provider.getSegment(manifest.id, 0))
const allowed = (fn) => {
  try { fn(); return true } catch { return false }
}
const pathComponents = ['go-stream', 'go.segment_1', '', '.', '..', 'go stream', 'nested/stream']
  .map((value) => allowed(() => assertSafePathComponent(value, 'stream id')))
const segmentIndexes = [0, 1, 100000, -1].map((value) => allowed(() => assertSegmentIndex(value)))
const outputPaths = ['.', 'go-segments', '../go-sibling', join(outputBasePath, 'go-absolute'), outputBasePath + '-sibling']
  .map((value) => allowed(() => resolveWithinBase(outputBasePath, value)))
const result = await provider.transcode(video, [{ name: 'go-low', width: 32, height: 24, videoBitrate: 60000, audioBitrate: 24000, codec: 'libx264rgb' }])
process.stdout.write(JSON.stringify({ manifest, audio: audioManifest, variants: result.variants,
    masterPlaylist: readFileSync(join(outputBasePath, result.masterManifestUri), 'utf8'),
    mediaPlaylist: provider.generateManifest(native.segments),
    customMedia: provider.generateManifest(native.segments, { segmentDuration: 3, outputPath: outputBasePath+'-sibling' }),
    eventPlaylist: generateMediaPlaylist(native.segments, { version: 7, playlistType: 'event', mediaSequence: 40, targetDuration: 3 }),
    segmentHash: digest(fromDisk), pathComponents, segmentIndexes, outputPaths }))
`
