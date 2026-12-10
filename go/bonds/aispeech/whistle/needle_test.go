package whistle

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
)

func TestNeedleMatchesPublishedSpeechLive(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_WHISTLE_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned Whistle package, Needle assets, and synthesized speech fixture")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the Whistle fixture directory")
	}
	assets := filepath.Join(fixture, "assets")
	for name, want := range map[string]string{
		"needle.js":    "a675c66f506a1b6f922d852c0cc0b82a843ce9d0fab6a80a408106f516df126f",
		"needle.wasm":  "7b73d09c17923bf81d6bdb82e19b3c343b8994f83d512ddec52eec9f6b029802",
		"whistle.cact": "b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb",
	} {
		content, err := os.ReadFile(filepath.Join(assets, name))
		checksum := sha256.Sum256(content)
		if err != nil || hex.EncodeToString(checksum[:]) != want {
			t.Fatalf("the pinned %s fixture failed its checksum", name)
		}
	}
	engine, err := OpenNeedle(NeedleConfig{
		NodeDir: fixture, EnginePath: filepath.Join(assets, "needle.js"),
		WASMPath: filepath.Join(assets, "needle.wasm"), WeightsPath: filepath.Join(assets, "whistle.cact"),
	})
	if err != nil {
		t.Fatal("could not open the pinned local Needle engine")
	}
	t.Cleanup(func() { _ = engine.Close() })
	runtime, err := NewRuntime(engine)
	if err != nil {
		t.Fatal("could not start the shared Needle runtime")
	}
	if second, err := NewRuntime(engine); err != nil || second != runtime {
		t.Fatal("the same Needle engine must reuse its stream lease")
	}
	provider, err := New(Config{Runtime: runtime})
	if err != nil {
		t.Fatal("could not create the Whistle speech provider")
	}
	wav, err := os.ReadFile(filepath.Join(assets, "go-spoken.wav"))
	if err != nil {
		t.Fatal("could not read the synthetic speech fixture")
	}
	const script = `
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createProvider,decodeWavToMono16k} from '@molecule/api-ai-speech-whistle';
const [assets] = process.argv.slice(1);
const audio = readFileSync(join(assets,'go-spoken.wav'));
const provider = createProvider({enginePath:join(assets,'needle.js'),wasmPath:join(assets,'needle.wasm'),weightsPath:join(assets,'whistle.cact')});
const batch = await provider.transcribe({audio,language:'en',timestampGranularity:'both'});
const {samples} = decodeWavToMono16k(audio);
const pcm = Buffer.alloc(samples.length*2);
for (let i=0;i<samples.length;i++) pcm.writeInt16LE(Math.round(samples[i]*32768),i*2);
async function* chunks() {
  for (let i=0;i<pcm.length;i+=7111) yield pcm.subarray(i,i+7111);
}
const events = [];
for await (const event of provider.transcribeStream(chunks(),{language:'en',sampleRate:16000})) events.push(event);
process.stdout.write(JSON.stringify({batch,events}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, assets)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NODE_NO_WARNINGS=1"}
	out, err := command.Output()
	var reference struct {
		Batch  aispeech.Transcript
		Events []aispeech.StreamEvent
	}
	const text = "The little red fox jumps over the lazy dog."
	if err != nil || json.Unmarshal(out, &reference) != nil || reference.Batch.Text != text ||
		len(reference.Batch.Words) != 9 || len(reference.Events) < 3 {
		t.Fatal("the published provider did not transcribe the synthetic audio in both modes")
	}
	result, err := provider.Transcribe(ctx, aispeech.Transcription{
		AudioInput: aispeech.AudioInput{Audio: wav}, Language: "en-US", TimestampGranularity: "both",
	})
	if err != nil || !reflect.DeepEqual(result, reference.Batch) {
		t.Fatal("Go batch transcription did not match the published text, language, segments and word timings")
	}
	samples, err := speechpcm.TargetFloat(wav)
	if err != nil {
		t.Fatal("could not decode the synthetic speech fixture")
	}
	pcm := make([]byte, 0, len(samples)*2)
	for _, sample := range samples {
		pcm = binary.LittleEndian.AppendUint16(pcm, uint16(int16(math.Round(float64(sample)*32768))))
	}
	const chunkSize = 7111
	chunks := make(chan []byte, (len(pcm)+chunkSize-1)/chunkSize)
	for pos := 0; pos < len(pcm); pos += chunkSize {
		chunks <- pcm[pos:min(pos+chunkSize, len(pcm))]
	}
	close(chunks)
	var events []aispeech.StreamEvent
	if err := provider.Stream(ctx, chunks, aispeech.StreamOptions{Language: "en", SampleRate: 16000}, func(event aispeech.StreamEvent) error {
		events = append(events, event)
		return nil
	}); err != nil || !reflect.DeepEqual(events, reference.Events) {
		t.Fatal("Go streaming did not match the published append-only transcription events")
	}
	if err := engine.Close(); err != nil {
		t.Fatal("could not stop the local Needle process")
	}
	if _, err := engine.Transcribe(ctx, samples, Options{}); !errors.Is(err, context.Canceled) {
		t.Fatal("the closed Needle engine accepted a new transcription")
	}
}
