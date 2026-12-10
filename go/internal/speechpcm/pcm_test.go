package speechpcm

import (
	"encoding/binary"
	"errors"
	"math"
	"reflect"
	"testing"
)

func TestWAVDecodesStereoAndRejectsTruncatedChunks(t *testing.T) {
	data := WAV([]byte{0, 0, 1, 0, 254, 255, 0, 0}, 16000)
	binary.LittleEndian.PutUint16(data[22:], 2)
	binary.LittleEndian.PutUint16(data[32:], 4)
	binary.LittleEndian.PutUint32(data[28:], 64000)
	rate, samples, err := DecodeWAV(data)
	if err != nil || rate != 16000 || !reflect.DeepEqual(samples, []int16{1, -1}) {
		t.Fatalf("stereo mix and PCM signed rounding: %d %v %v", rate, samples, err)
	}
	if _, _, err := DecodeWAV(data[:len(data)-1]); !errors.Is(err, ErrWAV) {
		t.Fatalf("truncated data chunk was accepted: %v", err)
	}
	if _, err := NewResampler(0, 16000); !errors.Is(err, ErrPCM) {
		t.Fatalf("zero source clock was accepted: %v", err)
	}
}

func TestFloatWAVPreservesFloatAndIntegerSamples(t *testing.T) {
	values := make([]byte, 12)
	for i, sample := range []float32{0.5, -0.5, 0.25} {
		binary.LittleEndian.PutUint32(values[4*i:], math.Float32bits(sample))
	}
	audio := WAV(values, 8000)
	binary.LittleEndian.PutUint16(audio[20:], 3)
	binary.LittleEndian.PutUint16(audio[32:], 4)
	binary.LittleEndian.PutUint16(audio[34:], 32)
	binary.LittleEndian.PutUint32(audio[28:], 32000)
	converted, err := TargetFloat(audio)
	if err != nil || !reflect.DeepEqual(converted, []float32{0.5, 0, -0.5, -0.125, 0.25, 0.25}) {
		t.Fatalf("float WAV resampling did not preserve values: %v %v", converted, err)
	}
	pcm := WAV([]byte{0, 0, 0, 64}, 16000)
	converted, err = TargetFloat(pcm)
	if err != nil || !reflect.DeepEqual(converted, []float32{0, 0.5}) {
		t.Fatalf("integer PCM WAV was not normalized: %v %v", converted, err)
	}
}

func TestFloatBlocksKeepsSubSamplePrecisionAcrossPCMChunks(t *testing.T) {
	input := make(chan []byte, 3)
	input <- []byte{0}
	input <- []byte{0, 1, 0, 255}
	input <- []byte{255, 128}
	close(input)
	var got [][]float32
	var tail []bool
	err := FloatBlocks(t.Context(), input, 8000, 2, func(block []float32, flushing bool) error {
		got = append(got, append([]float32(nil), block...))
		tail = append(tail, flushing)
		return nil
	})
	want := [][]float32{{0, 0.5 / 32768}, {1.0 / 32768, 0}, {-1.0 / 32768}}
	if err != nil || !reflect.DeepEqual(got, want) || !reflect.DeepEqual(tail, []bool{false, false, true}) {
		t.Fatalf("float PCM16 resampling differed across odd chunk boundaries: %v, %v", got, err)
	}
}
