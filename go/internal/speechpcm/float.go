package speechpcm

import (
	"encoding/binary"
	"math"
)

const maxFloatSamples = 8 << 20

// TargetFloat decodes an uncompressed integer or IEEE float WAV to mono float PCM at 16 kHz.
func TargetFloat(data []byte) ([]float32, error) {
	source, err := parseWave(data)
	if err != nil || source.rate < 4000 || source.rate > 384000 ||
		source.format != 1 && source.format != 3 || source.format == 3 && source.sampleWidth != 32 {
		return nil, ErrWAV
	}
	frames := len(source.audio) / source.blockAlign
	outputCount := int64(frames) * TargetRate / int64(source.rate)
	if frames > maxFloatSamples || outputCount > maxFloatSamples {
		return nil, ErrWAV
	}
	width := source.sampleWidth / 8
	mono := make([]float32, frames)
	for index := range mono {
		sum := float64(0)
		for channel := range source.channels {
			offset := index*source.blockAlign + channel*width
			sum += floatSample(source.audio[offset:offset+width], source.format)
		}
		mono[index] = float32(sum / float64(source.channels))
	}
	if source.rate == TargetRate {
		return mono, nil
	}
	converted := make([]float32, int(outputCount))
	for index := range converted {
		position := int64(index) * int64(source.rate)
		left := int(position / TargetRate)
		right := min(left+1, len(mono)-1)
		fraction := float64(position%TargetRate) / TargetRate
		converted[index] = float32(float64(mono[left])*(1-fraction) + float64(mono[right])*fraction)
	}
	return converted, nil
}

func floatSample(data []byte, format int) float64 {
	if format == 3 {
		sample := float64(math.Float32frombits(binary.LittleEndian.Uint32(data)))
		if math.IsNaN(sample) || math.IsInf(sample, 0) {
			return 0
		}
		return min(1, max(-1, sample))
	}
	switch len(data) {
	case 1:
		return float64(int(data[0])-128) / 128
	case 2:
		return float64(int16(binary.LittleEndian.Uint16(data))) / 32768
	case 3:
		value := int32(data[0]) | int32(data[1])<<8 | int32(data[2])<<16
		return float64(value<<8>>8) / 8388608
	default:
		return float64(int32(binary.LittleEndian.Uint32(data))) / 2147483648
	}
}

// FloatPCM16 converts an even-length frame of PCM16 little-endian bytes to normalized samples.
func FloatPCM16(data []byte) []float32 {
	out := make([]float32, len(data)/2)
	for i := range out {
		out[i] = float32(int16(binary.LittleEndian.Uint16(data[2*i:]))) / 32768
	}
	return out
}
