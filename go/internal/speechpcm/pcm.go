// Package speechpcm normalizes bounded PCM16 audio for self-hosted speech providers.
package speechpcm

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
)

const (
	TargetRate  = 16000
	MaxWAVBytes = 12 << 20
	MaxChunk    = 1 << 20
)

var (
	ErrWAV = errors.New("speech audio: expected a bounded PCM16 WAV file")
	ErrPCM = errors.New("speech audio: invalid PCM16 stream or sample rate")
)

func validRate(rate int) bool { return rate >= 4000 && rate <= 192000 }

// DecodeWAV returns source-rate mono samples, averaging down interleaved channels.
func DecodeWAV(data []byte) (int, []int16, error) {
	wave, err := parseWave(data)
	if err != nil || wave.format != 1 || !validRate(wave.rate) || wave.sampleWidth != 16 {
		return 0, nil, ErrWAV
	}
	output := make([]int16, len(wave.audio)/wave.blockAlign)
	for index := range output {
		offset := index * wave.blockAlign
		sum := int64(0)
		for channel := range wave.channels {
			start := offset + channel*2
			sum += int64(int16(binary.LittleEndian.Uint16(wave.audio[start : start+2])))
		}
		output[index] = rounded(sum, int64(wave.channels))
	}
	return wave.rate, output, nil
}

type wave struct {
	format, channels, rate, sampleWidth, blockAlign int
	audio                                           []byte
}

func parseWave(data []byte) (wave, error) {
	var result wave
	if len(data) < 12 || len(data) > MaxWAVBytes || string(data[:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return wave{}, ErrWAV
	}
	end := int64(binary.LittleEndian.Uint32(data[4:8])) + 8
	if end < 12 || end > int64(len(data)) {
		return wave{}, ErrWAV
	}
	limit := int(end)
	for offset := 12; offset+8 <= limit; {
		size := int64(binary.LittleEndian.Uint32(data[offset+4 : offset+8]))
		start := offset + 8
		if size > int64(limit-start) {
			return wave{}, ErrWAV
		}
		stop := start + int(size)
		chunk := data[start:stop]
		switch string(data[offset : offset+4]) {
		case "fmt ":
			if result.format != 0 || len(chunk) < 16 {
				return wave{}, ErrWAV
			}
			result.format = int(binary.LittleEndian.Uint16(chunk[0:2]))
			result.channels = int(binary.LittleEndian.Uint16(chunk[2:4]))
			result.rate = int(binary.LittleEndian.Uint32(chunk[4:8]))
			result.blockAlign = int(binary.LittleEndian.Uint16(chunk[12:14]))
			result.sampleWidth = int(binary.LittleEndian.Uint16(chunk[14:16]))
			if result.format == 0xfffe {
				pcmGuid := []byte{1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113}
				if len(chunk) < 40 || binary.LittleEndian.Uint16(chunk[16:18]) < 22 ||
					binary.LittleEndian.Uint16(chunk[18:20]) != 16 || !bytes.Equal(chunk[24:40], pcmGuid) {
					return wave{}, ErrWAV
				}
				result.format = 1
			}
		case "data":
			if result.audio != nil {
				return wave{}, ErrWAV
			}
			result.audio = chunk
		}
		offset = stop + int(size%2)
	}
	if result.channels < 1 || result.channels > 8 || result.sampleWidth < 8 || result.sampleWidth > 32 ||
		result.sampleWidth%8 != 0 || result.blockAlign != result.channels*result.sampleWidth/8 ||
		len(result.audio) == 0 || len(result.audio)%result.blockAlign != 0 {
		return wave{}, ErrWAV
	}
	return result, nil
}

// TargetWAV returns a 16 kHz mono WAV, suitable for OpenAI-compatible multipart routes.
func TargetWAV(data []byte) ([]byte, error) {
	audio, err := TargetPCM(data)
	if err != nil {
		return nil, err
	}
	return WAV(audio, TargetRate), nil
}

// TargetPCM returns mono, 16 kHz PCM16 little-endian audio from a WAV file.
func TargetPCM(data []byte) ([]byte, error) {
	rate, input, err := DecodeWAV(data)
	if err != nil {
		return nil, err
	}
	resampler, err := NewResampler(rate, TargetRate)
	if err != nil {
		return nil, err
	}
	converted := append(resampler.samples(input), resampler.finish()...)
	audio := encode(converted)
	if len(audio) > 32<<20 {
		return nil, ErrWAV
	}
	return audio, nil
}

// Blocks produces bounded PCM frames. The last frame can be shorter.
func Blocks(ctx context.Context, audio <-chan []byte, sourceRate, blockBytes int, send func([]byte) error) error {
	if audio == nil || send == nil || blockBytes < 2 || blockBytes > MaxChunk || blockBytes%2 != 0 {
		return ErrPCM
	}
	resampler, err := NewResampler(sourceRate, TargetRate)
	if err != nil {
		return err
	}
	return writeBlocks(ctx, audio, blockBytes, resampler.Push, resampler.Flush, func(data []byte, _ bool) error { return send(data) })
}

func writeBlocks[T any](ctx context.Context, audio <-chan []byte, blockSize int, push func([]byte) ([]T, error), flush func() ([]T, error), send func([]T, bool) error) error {
	var buffer []T
	writeFull := func(data []T, flushing bool) error {
		buffer = append(buffer, data...)
		for len(buffer) >= blockSize {
			if err := send(buffer[:blockSize], flushing); err != nil {
				return err
			}
			buffer = buffer[blockSize:]
		}
		return nil
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case chunk, open := <-audio:
			if !open {
				tail, err := flush()
				if err != nil {
					return err
				}
				if err := writeFull(tail, true); err != nil {
					return err
				}
				if len(buffer) != 0 {
					return send(buffer, true)
				}
				return nil
			}
			converted, err := push(chunk)
			if err != nil {
				return err
			}
			if err := writeFull(converted, false); err != nil {
				return err
			}
		}
	}
}

// WAV wraps nonempty, even-length mono PCM16 little-endian bytes.
func WAV(pcm []byte, rate int) []byte {
	output := make([]byte, 44+len(pcm))
	copy(output, "RIFF")
	binary.LittleEndian.PutUint32(output[4:], uint32(len(output)-8))
	copy(output[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(output[16:], 16)
	binary.LittleEndian.PutUint16(output[20:], 1)
	binary.LittleEndian.PutUint16(output[22:], 1)
	binary.LittleEndian.PutUint32(output[24:], uint32(rate))
	binary.LittleEndian.PutUint32(output[28:], uint32(rate*2))
	binary.LittleEndian.PutUint16(output[32:], 2)
	binary.LittleEndian.PutUint16(output[34:], 16)
	copy(output[36:], "data")
	binary.LittleEndian.PutUint32(output[40:], uint32(len(pcm)))
	copy(output[44:], pcm)
	return output
}

// Resampler retains the fractional interpolation position across PCM chunks.
type Resampler struct {
	src, dst int64
	position int64
	tail     []int16
	carry    byte
	hasCarry bool
}

func NewResampler(source, target int) (*Resampler, error) {
	if !validRate(source) || !validRate(target) {
		return nil, ErrPCM
	}
	return &Resampler{src: int64(source), dst: int64(target)}, nil
}

func (r *Resampler) Push(chunk []byte) ([]byte, error) {
	input, err := r.input(chunk)
	if err != nil {
		return nil, err
	}
	return encode(r.samples(input)), nil
}

func (r *Resampler) input(chunk []byte) ([]int16, error) {
	if len(chunk) > MaxChunk {
		return nil, ErrPCM
	}
	if r.hasCarry && len(chunk) > 0 {
		chunk = append([]byte{r.carry}, chunk...)
		r.hasCarry = false
	}
	if len(chunk)%2 != 0 {
		r.carry, r.hasCarry = chunk[len(chunk)-1], true
		chunk = chunk[:len(chunk)-1]
	}
	input := make([]int16, len(chunk)/2)
	for i := range input {
		input[i] = int16(binary.LittleEndian.Uint16(chunk[i*2:]))
	}
	return input, nil
}

func (r *Resampler) Flush() ([]byte, error) {
	if r.hasCarry {
		return nil, ErrPCM
	}
	return encode(r.finish()), nil
}

func (r *Resampler) samples(samples []int16) []int16 {
	if r.src == r.dst {
		return samples
	}
	return interpolate(r, samples, rounded)
}

func interpolate[T any](r *Resampler, samples []int16, convert func(int64, int64) T) []T {
	in := append(append([]int16(nil), r.tail...), samples...)
	if len(in) == 0 {
		return nil
	}
	out := make([]T, 0)
	for r.position/r.dst+1 < int64(len(in)) {
		index := r.position / r.dst
		fraction := r.position % r.dst
		weighted := int64(in[index])*(r.dst-fraction) + int64(in[index+1])*fraction
		out = append(out, convert(weighted, r.dst))
		r.position += r.src
	}
	drop := min(r.position/r.dst, int64(len(in)-1))
	r.tail = append(r.tail[:0], in[drop:]...)
	r.position -= drop * r.dst
	return out
}

func (r *Resampler) finish() []int16 {
	var output []int16
	for len(r.tail) > 0 && r.position <= int64(len(r.tail)-1)*r.dst {
		output = append(output, r.tail[r.position/r.dst])
		r.position += r.src
	}
	r.tail = nil
	r.position = 0
	return output
}

// rounded implements nearest-integer rounding with ties toward positive infinity.
func rounded(weighted, divisor int64) int16 {
	remainder := weighted % divisor
	integer := weighted / divisor
	if remainder < 0 {
		remainder += divisor
		integer--
	}
	if remainder*2 >= divisor {
		integer++
	}
	return int16(integer)
}

func encode(samples []int16) []byte {
	data := make([]byte, len(samples)*2)
	for i, sample := range samples {
		binary.LittleEndian.PutUint16(data[i*2:], uint16(sample))
	}
	return data
}
