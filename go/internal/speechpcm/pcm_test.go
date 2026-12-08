package speechpcm

import (
	"encoding/binary"
	"errors"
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
