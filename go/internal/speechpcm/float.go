package speechpcm

import (
	"context"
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

// FloatBlocks resamples PCM16 into bounded 16 kHz float blocks without rounding
// interpolated values to integers. An incomplete last PCM16 sample is ignored.
// The callback receives true for blocks emitted when the input closes.
func FloatBlocks(ctx context.Context, audio <-chan []byte, sourceRate, blockSamples int, send func([]float32, bool) error) error {
	if audio == nil || send == nil || blockSamples < 1 || blockSamples > MaxChunk/2 {
		return ErrPCM
	}
	r, err := NewResampler(sourceRate, TargetRate)
	if err != nil {
		return err
	}
	push := func(chunk []byte) ([]float32, error) {
		input, err := r.input(chunk)
		if err != nil {
			return nil, err
		}
		if sourceRate == TargetRate {
			return normalizeSamples(input), nil
		}
		return interpolate(r, input, func(weighted, rangeSize int64) float32 {
			return float32(float64(weighted) / float64(rangeSize*32768))
		}), nil
	}
	flush := func() ([]float32, error) { return normalizeSamples(r.finish()), nil }
	return writeBlocks(ctx, audio, blockSamples, push, flush, send)
}

func normalizeSamples(input []int16) []float32 {
	converted := make([]float32, len(input))
	for i, sample := range input {
		converted[i] = float32(sample) / 32768
	}
	return converted
}
