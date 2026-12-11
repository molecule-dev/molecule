package embeddinggemma

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"os"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/internal/localembedding"
)

func TestGemmaNativeAudioHelpers(t *testing.T) {
	const rate = 8_000
	var inputs [][]byte
	var samples [][]float32
	for _, encoding := range []struct{ tag, bits uint16 }{
		{1, 8}, {1, 16}, {1, 24}, {1, 32}, {3, 32}, {3, 64}, {0xfffe, 24},
	} {
		wave := stereoFixture(rate, encoding.tag, encoding.bits)
		decoded, err := DecodeWAV(wave)
		if err != nil || decoded.SampleRate != rate || !slices.Equal(decoded.Samples, []float32{-.25, .5, -.5, .75}) {
			t.Fatalf("WAVE format %d at %d bits did not mix channels correctly: %v", encoding.tag, encoding.bits, err)
		}
		actual, err := LoadAudio(t.Context(), embeddings.Media{Bytes: wave, MIMEType: "audio/X-WAV"}, nil)
		if err != nil || !slices.Equal(actual, []float32{-.25, .125, .5, 0, -.5, .125, .75, .75}) {
			t.Fatalf("WAVE format %d at %d bits did not resample correctly: %v", encoding.tag, encoding.bits, err)
		}
		inputs = append(inputs, wave)
		samples = append(samples, actual)
	}
	t.Run("published_provider", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_NODE_DIR")
		if directory == "" {
			t.Skip("requires the pinned published EmbeddingGemma provider")
		}
		payload, err := json.Marshal(inputs)
		if err != nil {
			t.Fatal("could not encode the test media")
		}
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", `
import {readFileSync} from 'node:fs';
const entry = import.meta.resolve('@molecule/api-ai-embeddings-embeddinggemma');
const {loadAudio} = await import(new URL('./media.js',entry));
const waves=JSON.parse(readFileSync(0,'utf8'));
const samples=await Promise.all(waves.map(async data => Array.from(await loadAudio(Buffer.from(data,'base64')))));
process.stdout.write(JSON.stringify(samples));
`)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		command.Stdin = bytes.NewReader(payload)
		raw, err := command.Output()
		var expected [][]float32
		if err != nil || json.Unmarshal(raw, &expected) != nil || !slices.EqualFunc(samples, expected, slices.Equal) {
			t.Fatal("native PCM conversion differed from the published media helpers")
		}
	})
}

func TestGemmaNativeMediaLimits(t *testing.T) {
	const reference = "go-audio-fixture"
	wave := stereoFixture(AudioSampleRate, 1, 16)
	var calls int
	resolver := func(_ context.Context, media embeddings.Media) ([]byte, error) {
		calls++
		if media.URI != reference {
			return nil, errors.New("unexpected test media reference")
		}
		return wave, nil
	}
	if samples, err := LoadAudio(t.Context(), embeddings.Media{URI: reference, MIMEType: "audio/wav"}, resolver); err != nil || len(samples) != 4 {
		t.Fatal("could not decode application-resolved media")
	}
	for _, media := range []embeddings.Media{
		{URI: reference, MIMEType: "audio/mpeg"},
		{URI: reference, Bytes: wave},
		{Bytes: []byte("invalid audio")},
	} {
		if _, err := LoadAudio(t.Context(), media, resolver); !errors.Is(err, localembedding.ErrInput) {
			t.Fatal("an invalid media source reached the audio decoder")
		}
	}
	if _, err := ReadMediaBytes(t.Context(), embeddings.Media{URI: reference}, nil); !errors.Is(err, localembedding.ErrInput) {
		t.Fatal("media could be opened without a resolver")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := LoadAudio(ctx, embeddings.Media{URI: reference}, resolver); !errors.Is(err, context.Canceled) || calls != 1 {
		t.Fatal("cancelled or rejected media invoked the application resolver")
	}
	if _, err := DecodeWAV(wave[:len(wave)-1]); !errors.Is(err, localembedding.ErrInput) {
		t.Fatal("the native decoder accepted a truncated WAVE chunk")
	}
	if _, err := Resample(DecodedAudio{Samples: make([]float32, 100), SampleRate: 1}, maxSampleRate); !errors.Is(err, localembedding.ErrInput) {
		t.Fatal("resampling accepted a result above the sample limit")
	}
}

func stereoFixture(rate uint32, format, bits uint16) []byte {
	var pcm []byte
	for _, sample := range []float64{-.75, .25, .375, .625, -.75, -.25, .625, .875} {
		switch {
		case format == 3 && bits == 32:
			pcm = binary.LittleEndian.AppendUint32(pcm, math.Float32bits(float32(sample)))
		case format == 3:
			pcm = binary.LittleEndian.AppendUint64(pcm, math.Float64bits(sample))
		case bits == 8:
			pcm = append(pcm, byte(sample*128+128))
		default:
			integer := int32(sample * math.Exp2(float64(bits-1)))
			pcm = append(pcm, binary.LittleEndian.AppendUint32(nil, uint32(integer))[:bits/8]...)
		}
	}
	length := uint32(16)
	if format == 0xfffe {
		length = 40
	}
	wave := append([]byte("RIFF\x00\x00\x00\x00WAVEfmt "), binary.LittleEndian.AppendUint32(nil, length)...)
	header := make([]byte, length)
	binary.LittleEndian.PutUint16(header, format)
	binary.LittleEndian.PutUint16(header[2:], 2)
	binary.LittleEndian.PutUint32(header[4:], rate)
	binary.LittleEndian.PutUint32(header[8:], rate*uint32(bits/4))
	binary.LittleEndian.PutUint16(header[12:], bits/4)
	binary.LittleEndian.PutUint16(header[14:], bits)
	if format == 0xfffe {
		binary.LittleEndian.PutUint16(header[16:], 22)
		binary.LittleEndian.PutUint16(header[18:], bits)
		copy(header[24:], []byte{1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71})
	}
	wave = append(wave, header...)
	wave = append(wave, []byte("JUNK\x01\x00\x00\x00a\x00data")...)
	wave = binary.LittleEndian.AppendUint32(wave, uint32(len(pcm)))
	wave = append(wave, pcm...)
	binary.LittleEndian.PutUint32(wave[4:], uint32(len(wave)-8))
	return wave
}
