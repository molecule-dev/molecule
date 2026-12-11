package audiorender

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestAudioRequestValidationMatchesPublishedHandler(t *testing.T) {
	const session = `{"duration":1,"channels":[]}`
	const badOptions = "options has an invalid sampleRate, channels or bitrate"
	const badFormat = "options.format must be one of: wav, mp3, flac"
	const badSession = "session has an invalid duration, masterVolume, channel or clip"
	cases := []struct{ Body, Error string }{
		{`{"session":` + session + `,"options":[]}`, "`options` must be an object"},
		{`{"session":` + session + `,"options":{"format":null}}`, badFormat},
		{`{"session":` + session + `,"options":{"format":"go-unknown"}}`, badFormat},
		{`{"session":` + session + `,"options":{"sampleRate":"8000"}}`, badOptions},
		{`{"session":` + session + `,"options":{"channels":null}}`, badOptions},
		{`{"session":` + session + `,"options":{"bitrate":128}}`, badOptions},
		{`{"session":{"channels":[]}}`, badSession},
		{`{"session":{"duration":null,"channels":[]}}`, badSession},
		{`{"session":{"duration":1,"masterVolume":null,"channels":[]}}`, badSession},
	}
	for _, fixture := range cases {
		_, _, err := parseAudioRequest(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/render/audio", strings.NewReader(fixture.Body)))
		if err == nil || err.Error() != fixture.Error {
			t.Fatalf("audio request did not return %q", fixture.Error)
		}
	}
	request := httptest.NewRequest(http.MethodPost, "/render/audio", strings.NewReader(`{"session":`+session+`,"options":{"sampleRate":8000.0,"channels":2e0}}`))
	if _, options, err := parseAudioRequest(httptest.NewRecorder(), request); err != nil || options.SampleRate != 8000 || options.Channels != 2 {
		t.Fatal("integer sample rates and channel counts must accept JSON decimal and exponent notation")
	}
	t.Run("published-handler", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_AUDIO_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the pinned TypeScript audio routes")
		}
		const script = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAudioRenderRoutes } from '@molecule/api-audio-render';
const routes = createAudioRenderRoutes({mediaRoot: process.argv[1], outputDir: process.argv[1]});
for (const fixture of JSON.parse(readFileSync(0,'utf8'))) {
  let status, body;
  await routes.enqueue({body: JSON.parse(fixture.Body)}, {
    setStatus(code) { status = code; }, sendJson(value) { body = value; },
  });
  assert.equal(status, 400);
  assert.deepEqual(body, {error: fixture.Error});
}
`
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, t.TempDir())
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		input, err := json.Marshal(cases)
		if err != nil {
			t.Fatal(err)
		}
		command.Stdin = bytes.NewReader(input)
		if err := command.Run(); err != nil {
			t.Fatal("the published audio route disagreed with the request validation fixtures")
		}
	})
}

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
		{Duration: .3, Channels: []Channel{{
			ID: "go-filters", Pan: .35, Clips: []Clip{{AudioURL: source, Duration: .12, StartTime: .04}},
			Effects: []Effect{
				{Kind: "highpass", Params: map[string]any{"f": 200}},
				{Kind: "lowpass", Params: map[string]any{"frequency": "2100"}},
				{Kind: "reverb", Params: map[string]any{"delays": 40, "decays": .3}},
			},
		}}},
		{Duration: .3, Channels: []Channel{{
			ID: "go-fractional-delay", Clips: []Clip{{AudioURL: source, Duration: .12, StartTime: .0405}},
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
	for index, name := range []string{"silence", "overlapping-clips", "decibel-gain", "pan-filters-and-reverb", "fractional-millisecond-delay"} {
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
