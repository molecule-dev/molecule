package localembedding

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestGemmaWorkerAudioMatchesPublishedProvider(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript EmbeddingGemma provider")
	}
	root := t.TempDir()
	module := filepath.Join(root, "node_modules", "@huggingface", "transformers")
	if err := os.MkdirAll(module, 0700); err != nil {
		t.Fatal(err)
	}
	for name, contents := range map[string]string{
		"package.json": `{"name":"@huggingface/transformers","type":"module","exports":"./index.mjs"}`,
		"index.mjs": `export const env = {};
export const AutoConfig = {async from_pretrained() { return {} }};
export const AutoTokenizer = {async from_pretrained() { return () => ({}) }};
export const AutoProcessor = {async from_pretrained() {
  return async (text, image, audio) => {
    if (text !== null || image !== null || !(audio instanceof Float32Array)) throw new Error('expected only PCM audio');
    return audio;
  };
}};
export const AutoModel = {async from_pretrained() {
  return async audio => ({sentence_embedding:{tolist: () => [
    audio.length > 1000 ? [audio.length, audio[0], audio.at(-1)] : Array.from(audio),
  ]}});
}};`,
	} {
		if err := os.WriteFile(filepath.Join(module, name), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	worker, err := New(Settings{Kind: "embeddinggemma", Model: "go-fixture", Modalities: []string{"text", "audio"}, Threads: 1}, root, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = worker.Close() })
	for _, example := range []struct {
		name string
		rate uint32
	}{
		{"upsample", 8000}, {"unchanged_rate", 16000}, {"downsample", 22050},
	} {
		t.Run(example.name, func(t *testing.T) {
			wave := gemmaStereoWave(example.rate)
			command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", `
const entry = import.meta.resolve('@molecule/api-ai-embeddings-embeddinggemma');
const {loadAudio} = await import(new URL('./media.js', entry));
const audio = await loadAudio({data: Buffer.from(process.argv[1], 'base64'), mimeType: 'audio/wav'});
process.stdout.write(JSON.stringify(Array.from(audio)));
`, base64.StdEncoding.EncodeToString(wave))
			command.Dir = reference
			command.Env = []string{"PATH=" + os.Getenv("PATH")}
			output, err := command.Output()
			var expected []float64
			if err != nil || json.Unmarshal(output, &expected) != nil || len(expected) == 0 {
				t.Fatal("the published EmbeddingGemma provider could not decode the fixture")
			}
			vectors, err := worker.Infer(t.Context(), []Input{{Audio: wave}})
			if err != nil || len(vectors) != 1 || !slices.Equal(vectors[0], expected) {
				t.Fatalf("Go worker samples differ from the published provider: %v", err)
			}
		})
	}
	t.Run("five-minute-audio", func(t *testing.T) {
		const sampleRate = 8000
		wave := gemmaMonoWave(sampleRate, 300)
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", `
import {readFileSync} from 'node:fs';
const entry = import.meta.resolve('@molecule/api-ai-embeddings-embeddinggemma');
const {loadAudio} = await import(new URL('./media.js', entry));
const samples = await loadAudio(readFileSync(0));
process.stdout.write(JSON.stringify([samples.length, samples[0], samples.at(-1)]));
`)
		command.Dir = reference
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		command.Stdin = bytes.NewReader(wave)
		output, err := command.Output()
		var expected []float64
		if err != nil || json.Unmarshal(output, &expected) != nil || !slices.Equal(expected, []float64{16_000 * 300, 0.5, -0.5}) {
			t.Fatal("the published EmbeddingGemma provider did not resample five minutes of WAV audio")
		}
		vectors, err := worker.Infer(t.Context(), []Input{{Audio: wave}})
		if err != nil || len(vectors) != 1 || !slices.Equal(vectors[0], expected) {
			t.Fatal("Go worker did not preserve the published five-minute WAV result")
		}
		if _, err := worker.Infer(t.Context(), []Input{{Audio: gemmaMonoWave(sampleRate, 301)}}); err == nil {
			t.Fatal("Go worker accepted an audio duration beyond the model's input budget")
		}
	})
}

func gemmaMonoWave(sampleRate, seconds int) []byte {
	frames := sampleRate * seconds
	wave := make([]byte, 44+frames)
	copy(wave, "RIFF")
	binary.LittleEndian.PutUint32(wave[4:], uint32(len(wave)-8))
	copy(wave[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wave[16:], 16)
	binary.LittleEndian.PutUint16(wave[20:], 1)
	binary.LittleEndian.PutUint16(wave[22:], 1)
	binary.LittleEndian.PutUint32(wave[24:], uint32(sampleRate))
	binary.LittleEndian.PutUint32(wave[28:], uint32(sampleRate))
	binary.LittleEndian.PutUint16(wave[32:], 1)
	binary.LittleEndian.PutUint16(wave[34:], 8)
	copy(wave[36:], "data")
	binary.LittleEndian.PutUint32(wave[40:], uint32(frames))
	wave[44], wave[len(wave)-1] = 192, 64
	return wave
}

func gemmaStereoWave(sampleRate uint32) []byte {
	samples := []float64{0.123456789, 0.875321341, -0.312346431, -0.713046198, 0.991239123, -0.072339998, 0.331591184, 0.213531251}
	wave := make([]byte, 44+len(samples)*8)
	copy(wave, "RIFF")
	binary.LittleEndian.PutUint32(wave[4:], uint32(len(wave)-8))
	copy(wave[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wave[16:], 16)
	binary.LittleEndian.PutUint16(wave[20:], 3)
	binary.LittleEndian.PutUint16(wave[22:], 2)
	binary.LittleEndian.PutUint32(wave[24:], sampleRate)
	binary.LittleEndian.PutUint32(wave[28:], sampleRate*16)
	binary.LittleEndian.PutUint16(wave[32:], 16)
	binary.LittleEndian.PutUint16(wave[34:], 64)
	copy(wave[36:], "data")
	binary.LittleEndian.PutUint32(wave[40:], uint32(len(samples)*8))
	for i, sample := range samples {
		binary.LittleEndian.PutUint64(wave[44+i*8:], math.Float64bits(sample))
	}
	return wave
}
