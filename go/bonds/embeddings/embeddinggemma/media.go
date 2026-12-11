package embeddinggemma

import (
	"context"
	"encoding/binary"
	"math"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/internal/localembedding"
)

// AudioSampleRate is the sample rate expected by the EmbeddingGemma audio encoder.
const AudioSampleRate = 16_000

const (
	maxMediaBytes   = 8 << 20
	maxAudioSamples = 8 << 20
	maxSampleRate   = 384_000
	maxAudioSeconds = 300
)

// ReadMediaBytes returns bounded inline media or a reference resolved by the application.
func ReadMediaBytes(ctx context.Context, source embeddings.Media, resolve func(context.Context, embeddings.Media) ([]byte, error)) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	data := source.Bytes
	if source.URI != "" {
		if len(data) != 0 || len(source.URI) > 4096 || resolve == nil {
			return nil, localembedding.ErrInput
		}
		var err error
		data, err = resolve(ctx, source)
		if err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(data) == 0 || len(data) > maxMediaBytes {
		return nil, localembedding.ErrInput
	}
	return data, nil
}

// DecodedAudio is a mono PCM signal with its original sample rate.
type DecodedAudio struct {
	Samples    []float32
	SampleRate int
}

type waveFrames struct {
	data                      []byte
	channels, rate, bits, tag int
}

func parseWAV(data []byte) (waveFrames, error) {
	if len(data) < 12 || len(data) > maxMediaBytes || string(data[:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return waveFrames{}, localembedding.ErrInput
	}
	var format waveFrames
	for offset := 12; offset+8 <= len(data); {
		start := offset + 8
		rawSize := binary.LittleEndian.Uint32(data[offset+4 : start])
		if uint64(rawSize) > uint64(len(data)-start) {
			return waveFrames{}, localembedding.ErrInput
		}
		size := int(rawSize)
		chunk := data[start : start+size]
		switch string(data[offset : offset+4]) {
		case "fmt ":
			if size < 16 {
				return waveFrames{}, localembedding.ErrInput
			}
			format.tag = int(binary.LittleEndian.Uint16(chunk))
			format.channels = int(binary.LittleEndian.Uint16(chunk[2:]))
			rate := binary.LittleEndian.Uint32(chunk[4:])
			if rate < 1_000 || rate > maxSampleRate {
				return waveFrames{}, localembedding.ErrInput
			}
			format.rate = int(rate)
			format.bits = int(binary.LittleEndian.Uint16(chunk[14:]))
			if format.tag == 0xfffe && size >= 26 {
				format.tag = int(binary.LittleEndian.Uint16(chunk[24:]))
			}
		case "data":
			format.data = chunk
		}
		if format.data != nil {
			break
		}
		offset = start + size + size%2
	}
	integer := format.tag == 1 && slices.Contains([]int{8, 16, 24, 32}, format.bits)
	floating := format.tag == 3 && (format.bits == 32 || format.bits == 64)
	if !(integer || floating) || format.channels < 1 || format.channels > 32 || format.rate == 0 {
		return waveFrames{}, localembedding.ErrInput
	}
	frames := len(format.data) / (format.channels * (format.bits / 8))
	if frames == 0 || frames > format.rate*maxAudioSeconds {
		return waveFrames{}, localembedding.ErrInput
	}
	return format, nil
}

func (frames waveFrames) sample(raw []byte) float64 {
	if frames.tag == 3 {
		if frames.bits == 32 {
			return float64(math.Float32frombits(binary.LittleEndian.Uint32(raw)))
		}
		return math.Float64frombits(binary.LittleEndian.Uint64(raw))
	}
	switch frames.bits {
	case 8:
		return float64(int(raw[0])-128) / 128
	case 16:
		return float64(int16(binary.LittleEndian.Uint16(raw))) / 32_768
	case 24:
		sample := int32(raw[0]) | int32(raw[1])<<8 | int32(int8(raw[2]))<<16
		return float64(sample) / 8_388_608
	default:
		return float64(int32(binary.LittleEndian.Uint32(raw))) / 2_147_483_648
	}
}

// DecodeWAV decodes integer PCM and IEEE float WAVE files and mixes channels to mono.
func DecodeWAV(data []byte) (DecodedAudio, error) {
	frames, err := parseWAV(data)
	if err != nil {
		return DecodedAudio{}, err
	}
	stride := frames.bits / 8
	width := stride * frames.channels
	samples := make([]float32, len(frames.data)/width)
	for index := range samples {
		var sum float64
		for channel := range frames.channels {
			offset := index*width + channel*stride
			sum += frames.sample(frames.data[offset : offset+stride])
		}
		mean := sum / float64(frames.channels)
		if !(mean >= -math.MaxFloat32 && mean <= math.MaxFloat32) {
			return DecodedAudio{}, localembedding.ErrInput
		}
		samples[index] = float32(mean)
	}
	return DecodedAudio{Samples: samples, SampleRate: frames.rate}, nil
}

// Resample changes the sample rate with linear interpolation.
func Resample(audio DecodedAudio, targetRate int) ([]float32, error) {
	if audio.SampleRate < 1 || audio.SampleRate > maxSampleRate || targetRate < 1 || targetRate > maxSampleRate || len(audio.Samples) > maxAudioSamples {
		return nil, localembedding.ErrInput
	}
	if targetRate == audio.SampleRate {
		return audio.Samples, nil
	}
	ratio := float64(audio.SampleRate) / float64(targetRate)
	count := math.Floor(float64(len(audio.Samples)) / ratio)
	if count > maxAudioSamples {
		return nil, localembedding.ErrInput
	}
	output := make([]float32, int(count))
	last := len(audio.Samples) - 1
	for index := range output {
		position := float64(index) * ratio
		left := int(position)
		fraction := position - float64(left)
		right := min(left+1, last)
		output[index] = float32(float64(audio.Samples[left])*(1-fraction) + float64(audio.Samples[right])*fraction)
	}
	return output, nil
}

func acceptsWaveMIME(mime string) bool {
	return slices.Contains([]string{"", "audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave"}, strings.ToLower(mime))
}

// LoadAudio loads bounded WAVE media as mono samples at the model's sample rate.
func LoadAudio(ctx context.Context, source embeddings.Media, resolve func(context.Context, embeddings.Media) ([]byte, error)) ([]float32, error) {
	if !acceptsWaveMIME(source.MIMEType) {
		return nil, localembedding.ErrInput
	}
	data, err := ReadMediaBytes(ctx, source, resolve)
	if err != nil {
		return nil, err
	}
	audio, err := DecodeWAV(data)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return Resample(audio, AudioSampleRate)
}
