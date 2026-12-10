// Package whistle adapts a local Cactus Needle engine to Molecule speech.
package whistle

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
)

const (
	MaxClipSeconds     = 30
	maxTranscriptBytes = 1 << 20
	maxKeywordBytes    = 32 << 10
)

var (
	ErrEngine = errors.New("whistle: configure a local Needle engine")
	ErrInput  = errors.New("whistle: unsupported language or transcription settings")
)

type Options struct {
	Language       string
	Keywords       string
	WordTimestamps bool
}

type Result struct {
	Text     string
	Language string
	Words    []aispeech.Word
}

type Progress struct {
	Text    string
	Pending string
}

// Engine implements Needle's local in-process transcription and its single active stream.
type Engine interface {
	Transcribe(context.Context, []float32, Options) (Result, error)
	StreamProcess(context.Context, []float32, Options) (Progress, error)
	StreamStop(context.Context) (Progress, error)
}

// Runtime serializes access to one engine instance. Share it across providers using that engine.
type Runtime struct {
	engine Engine
	gate   chan struct{}
	failed bool
}

func NewRuntime(engine Engine) (*Runtime, error) {
	if engine == nil {
		return nil, ErrEngine
	}
	if needle, ok := engine.(*Needle); ok {
		if needle == nil || needle.runtime == nil {
			return nil, ErrEngine
		}
		return needle.runtime, nil
	}
	return newRuntime(engine), nil
}

func newRuntime(engine Engine) *Runtime {
	gate := make(chan struct{}, 1)
	gate <- struct{}{}
	return &Runtime{engine: engine, gate: gate}
}

func (r *Runtime) acquire(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-r.gate:
		if ctx.Err() != nil {
			r.release()
			return ctx.Err()
		}
		if r.failed {
			r.release()
			return ErrEngine
		}
		return nil
	}
}

func (r *Runtime) release() { r.gate <- struct{}{} }

type Config struct {
	Runtime         *Runtime
	DefaultLanguage string
	DefaultKeywords []string
}

type Provider struct {
	runtime            *Runtime
	language, keywords string
}

var (
	_ aispeech.Transcriber          = (*Provider)(nil)
	_ aispeech.StreamingTranscriber = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	if config.Runtime == nil || config.Runtime.engine == nil {
		return nil, ErrEngine
	}
	language, err := Language(config.DefaultLanguage)
	if err != nil {
		return nil, err
	}
	keywords := strings.Join(config.DefaultKeywords, "\n")
	if len(keywords) > maxKeywordBytes || strings.ContainsRune(keywords, 0) {
		return nil, ErrInput
	}
	return &Provider{runtime: config.Runtime, language: language, keywords: keywords}, nil
}

func (*Provider) Name() string     { return "whistle" }
func (*Provider) AppendOnly() bool { return true }

func Language(input string) (string, error) {
	base, _, _ := strings.Cut(input, "-")
	switch language := strings.ToLower(base); language {
	case "", "en", "de", "fr", "es", "it", "nl", "pl":
		return language, nil
	default:
		return "", ErrInput
	}
}

// NormalizeKeywords trims each line in a human-entered keyword list.
// The provider itself forwards explicitly supplied keyword text verbatim.
func NormalizeKeywords(input string) string {
	raw := strings.Split(input, "\n")
	items := make([]string, 0, len(raw))
	for _, part := range raw {
		if text := strings.TrimSpace(part); text != "" {
			items = append(items, text)
		}
	}
	return strings.Join(items, "\n")
}

func (p *Provider) options(language, prompt string, words bool) (Options, error) {
	if language == "" {
		language = p.language
	}
	normalized, err := Language(language)
	if err != nil || len(prompt) > maxKeywordBytes || strings.ContainsRune(prompt, 0) {
		return Options{}, ErrInput
	}
	keywords := p.keywords
	if prompt != "" {
		keywords = prompt
	}
	return Options{Language: normalized, Keywords: keywords, WordTimestamps: words}, nil
}

func (p *Provider) Transcribe(ctx context.Context, input aispeech.Transcription) (aispeech.Transcript, error) {
	if err := ctx.Err(); err != nil {
		return aispeech.Transcript{}, err
	}
	options, err := p.options(input.Language, input.Prompt, input.TimestampGranularity == "word" || input.TimestampGranularity == "both")
	if err != nil {
		return aispeech.Transcript{}, err
	}
	samples, err := speechpcm.TargetFloat(input.Audio)
	if err != nil {
		return aispeech.Transcript{}, err
	}
	if err := p.runtime.acquire(ctx); err != nil {
		return aispeech.Transcript{}, err
	}
	defer p.runtime.release()
	duration := float64(len(samples)) / speechpcm.TargetRate
	out := aispeech.Transcript{Duration: &duration}
	var text strings.Builder
	const size = MaxClipSeconds * speechpcm.TargetRate
	for offset := 0; offset < len(samples); offset += size {
		if err := ctx.Err(); err != nil {
			return aispeech.Transcript{}, err
		}
		limit := min(len(samples), offset+size)
		result, err := p.runtime.engine.Transcribe(ctx, samples[offset:limit], options)
		if err != nil {
			return aispeech.Transcript{}, err
		}
		if out.Language == "" {
			out.Language = result.Language
		}
		value := strings.TrimSpace(result.Text)
		if value == "" {
			continue
		}
		if err := appendText(&text, value); err != nil {
			return aispeech.Transcript{}, err
		}
		begin, end := float64(offset)/speechpcm.TargetRate, float64(limit)/speechpcm.TargetRate
		out.Segments = append(out.Segments, aispeech.Segment{ID: len(out.Segments), Text: value, Start: begin, End: end})
		if options.WordTimestamps {
			for _, word := range result.Words {
				if word.Start >= 0 && word.End >= word.Start && word.End <= end-begin+0.01 {
					word.Start += begin
					word.End += begin
					out.Words = append(out.Words, word)
				}
			}
		}
	}
	out.Text = text.String()
	return out, nil
}

func appendText(out *strings.Builder, value string) error {
	if len(value) > maxTranscriptBytes-out.Len()-1 {
		return ErrInput
	}
	if out.Len() > 0 {
		out.WriteByte(' ')
	}
	out.WriteString(value)
	return nil
}

func (p *Provider) Stream(ctx context.Context, audio <-chan []byte, input aispeech.StreamOptions, emit func(aispeech.StreamEvent) error) error {
	if audio == nil || emit == nil {
		return ErrInput
	}
	options, err := p.options(input.Language, input.Prompt, false)
	if err != nil {
		return err
	}
	if input.SampleRate == 0 {
		input.SampleRate = speechpcm.TargetRate
	}
	var committed strings.Builder
	var pending string
	started, stopped := false, false
	defer func() {
		if started {
			if !stopped {
				cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
				defer cancel()
				if _, err := p.runtime.engine.StreamStop(cleanup); err != nil {
					p.runtime.failed = true
				}
			}
			p.runtime.release()
		}
	}()

	delta := func(value string) error {
		text := strings.TrimSpace(value)
		if text == "" {
			return nil
		}
		if err := appendText(&committed, text); err != nil {
			return err
		}
		return emit(aispeech.StreamEvent{Type: aispeech.TranscriptDelta, Text: text})
	}
	err = speechpcm.FloatBlocks(ctx, audio, input.SampleRate, speechpcm.TargetRate, func(frame []float32, flushing bool) error {
		if !started {
			if err := p.runtime.acquire(ctx); err != nil {
				return err
			}
			started = true
		}
		part, err := p.runtime.engine.StreamProcess(ctx, frame, options)
		if err != nil {
			return err
		}
		if err := delta(part.Text); err != nil {
			return err
		}
		if flushing {
			return nil
		}
		next := strings.TrimSpace(part.Pending)
		if len(next) > maxTranscriptBytes {
			return ErrInput
		}
		changed := next != pending
		pending = next
		if changed && pending != "" {
			return emit(aispeech.StreamEvent{Type: aispeech.PartialTranscript, Text: pending})
		}
		return nil
	})
	if err != nil || !started {
		return err
	}
	tail, err := p.runtime.engine.StreamStop(ctx)
	if err != nil {
		return err
	}
	stopped = true
	if err := delta(tail.Text); err != nil {
		return err
	}
	if committed.Len() != 0 {
		return emit(aispeech.StreamEvent{Type: aispeech.FinalTranscript, Text: committed.String()})
	}
	return nil
}
