package hls_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedHLS, ffmpeg, video, base, hex.EncodeToString(segmentHash[:]))
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(manifestInput)
	output, err := command.Output()
	var reference struct {
		Manifest       mediastreaming.Manifest
		Variants       []mediastreaming.Variant
		MasterPlaylist string
		MediaPlaylist  string
		SegmentHash    string
	}
	if err != nil || json.Unmarshal(output, &reference) != nil {
		t.Fatal("the published TypeScript FFmpeg streaming contract did not complete")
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
import { createProvider } from '@molecule/api-media-streaming-hls'
const [ffmpegPath, video, outputBasePath, goDigest] = process.argv.slice(1)
const native = JSON.parse(readFileSync(0, 'utf8'))
const provider = createProvider({ ffmpegPath, outputBasePath, segmentDuration: 1 })
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
assert.equal(digest(await provider.getSegment(native.id, 0)), goDigest)
const manifest = await provider.createStream(await readFileSync(video))
const reopened = createProvider({ ffmpegPath, outputBasePath, segmentDuration: 1 })
const fromDisk = await reopened.getSegment(manifest.id, 0)
assert.deepEqual(fromDisk, await provider.getSegment(manifest.id, 0))
const result = await provider.transcode(video, [{ name: 'go-low', width: 32, height: 24, videoBitrate: 60000, audioBitrate: 24000, codec: 'libx264rgb' }])
process.stdout.write(JSON.stringify({ manifest, variants: result.variants,
    masterPlaylist: readFileSync(join(outputBasePath, result.masterManifestUri), 'utf8'),
    mediaPlaylist: provider.generateManifest(native.segments), segmentHash: digest(fromDisk) }))
`
