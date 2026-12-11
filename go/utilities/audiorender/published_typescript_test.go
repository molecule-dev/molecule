package audiorender

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestAudioFFmpegMixMatchesPublishedWorker(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_AUDIO_NODE_DIR")
	if fixture == "" || os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("requires the published TypeScript audio worker and FFmpeg")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	media, output := t.TempDir(), t.TempDir()
	source := writeTone(t, media)
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	masterVolume, volume := 0.5, 0.75
	sessions := []Session{
		{Duration: .3, Channels: []Channel{}},
		{Duration: .3, MasterVolume: &masterVolume, Channels: []Channel{
			{ID: "go-track", Volume: &volume, Clips: []Clip{
				{AudioURL: source, Duration: .12, StartTime: .04, SourceOffset: .02},
				{AudioURL: source, Duration: .08, StartTime: .10, SourceOffset: .08},
			}},
			{ID: "go-muted", Muted: true, Clips: []Clip{{AudioURL: source, Duration: .2}}},
		}},
		{Duration: .3, Channels: []Channel{{
			ID: "go-decibels", Clips: []Clip{{AudioURL: source, Duration: .12, StartTime: .04}},
			Effects: []Effect{{Kind: "gain"}, {Kind: "gain", Params: map[string]any{"value": "-6dB"}}},
		}}},
	}
	payload, err := json.Marshal(sessions)
	if err != nil {
		t.Fatal(err)
	}
	const program = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {processAudioRenderJob} from '@molecule/api-audio-render';
const output = process.argv[1];
const sessions = JSON.parse(readFileSync(0, 'utf8'));
for (const [index,session] of sessions.entries()) {
  const result = await processAudioRenderJob({jobId:'go-audio-'+index, session, format:'wav',
    options:{sampleRate:8000, channels:2}, outputPath:join(output,'go-published-'+index+'.wav')});
	  assert.equal(result.status,'completed',result.error);
}
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, output)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TMPDIR=" + output}
	command.Stdin = bytes.NewReader(payload)
	if report, err := command.CombinedOutput(); err != nil {
		t.Fatalf("published audio worker did not finish: %v\n%s", err, report)
	}
	for index, name := range []string{"silence", "overlapping-clips", "decibel-gain"} {
		t.Run(name, func(t *testing.T) {
			native, err := renderer.Render(ctx, sessions[index], Options{Format: WAV, SampleRate: 8000, Channels: 2})
			if err != nil {
				t.Fatal(err)
			}
			readPCM := func(path string) []byte {
				t.Helper()
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal("could not load the rendered fixture")
				}
				return wavChunk(t, data, "data")
			}
			published := "go-published-" + strconv.Itoa(index) + ".wav"
			actual, expected := readPCM(native), readPCM(filepath.Join(output, published))
			if len(actual) != 2400*4 || len(expected) == 0 || len(expected) > len(actual) || len(expected)%4 != 0 {
				t.Fatalf("unexpected stereo layout or duration: Go %d bytes, published %d bytes", len(actual), len(expected))
			}
			var peakDelta float64
			for offset := 0; offset < len(expected); offset += 2 {
				a := int16(binary.LittleEndian.Uint16(actual[offset:]))
				b := int16(binary.LittleEndian.Uint16(expected[offset:]))
				peakDelta = max(peakDelta, math.Abs(float64(a)-float64(b)))
			}
			if peakDelta > 1 {
				t.Fatalf("Go and TypeScript sample amplitudes differed by up to %.0f PCM units", peakDelta)
			}
			// The published worker stops at the final clip. Go keeps the session's full timeline.
			if len(bytes.Trim(actual[len(expected):], "\x00")) != 0 {
				t.Fatal("Go added audible samples after the last published sample")
			}
		})
	}
}
