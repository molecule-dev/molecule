package whistle

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
)

type fixture struct {
	batchSizes    []int
	batchOptions  []Options
	streamOptions Options
	streamSamples int
	started       bool
	stops         int
	stopError     error
}

func (f *fixture) Transcribe(_ context.Context, samples []float32, options Options) (Result, error) {
	f.batchSizes = append(f.batchSizes, len(samples))
	f.batchOptions = append(f.batchOptions, options)
	return Result{Text: " go-window ", Language: "de", Words: []aispeech.Word{{Word: "go-window", Start: 0.2, End: 0.6}}}, nil
}

func (f *fixture) StreamProcess(_ context.Context, samples []float32, options Options) (Progress, error) {
	if f.started {
		return Progress{}, errors.New("engine session unexpectedly carried prior audio")
	}
	f.started = true
	f.streamOptions = options
	f.streamSamples = len(samples)
	return Progress{Text: "go-stable", Pending: "go-draft"}, nil
}

func (f *fixture) StreamStop(context.Context) (Progress, error) {
	f.stops++
	if f.stopError != nil {
		return Progress{}, f.stopError
	}
	f.started = false
	return Progress{Text: "go-tail"}, nil
}

func providerFor(t *testing.T, config Config, engine Engine) *Provider {
	t.Helper()
	var err error
	config.Runtime, err = NewRuntime(engine)
	if err != nil {
		t.Fatal(err)
	}
	p, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestWhistleBatchWindowsAndWordOffsets(t *testing.T) {
	var engine fixture
	provider := providerFor(t, Config{DefaultLanguage: "de-DE", DefaultKeywords: []string{" go-first ", "", "go-second"}}, &engine)
	const samples = 31 * speechpcm.TargetRate
	clip := speechpcm.WAV(make([]byte, 2*samples), speechpcm.TargetRate)
	out, err := provider.Transcribe(t.Context(), aispeech.Transcription{
		AudioInput: aispeech.AudioInput{Audio: clip}, TimestampGranularity: "both",
	})
	if err != nil || !reflect.DeepEqual(engine.batchSizes, []int{30 * speechpcm.TargetRate, speechpcm.TargetRate}) ||
		len(engine.batchOptions) != 2 || engine.batchOptions[0] != (Options{Language: "de", Keywords: " go-first \n\ngo-second", WordTimestamps: true}) {
		t.Fatalf("batch inputs or options: %+v %v", engine.batchSizes, err)
	}
	if out.Duration == nil || *out.Duration != 31 || out.Language != "de" || out.Text != "go-window go-window" ||
		len(out.Segments) != 2 || out.Segments[1].Start != 30 || out.Segments[1].End != 31 ||
		len(out.Words) != 2 || out.Words[1].Start != 30.2 || out.Words[1].End != 30.6 {
		t.Fatalf("stitched transcription has incorrect text or timestamps: %+v", out)
	}
	if _, err := provider.Transcribe(t.Context(), aispeech.Transcription{AudioInput: aispeech.AudioInput{Audio: clip}, Language: "et"}); !errors.Is(err, ErrInput) {
		t.Fatalf("Whistle accepted an unsupported language: %v", err)
	}
}

func pcmInput() <-chan []byte {
	audio := make(chan []byte, 2)
	audio <- []byte{0}
	audio <- []byte{0, 208, 7}
	close(audio)
	return audio
}

func TestWhistleStreamCleanupAndAppendOnly(t *testing.T) {
	var engine fixture
	provider := providerFor(t, Config{}, &engine)
	ctx := t.Context()
	closedView := errors.New("go-view-closed")
	err := provider.Stream(ctx, pcmInput(), aispeech.StreamOptions{SampleRate: 8000}, func(aispeech.StreamEvent) error {
		return closedView
	})
	if !errors.Is(err, closedView) || engine.started || engine.stops != 1 {
		t.Fatalf("abandoned session did not clean its engine state: %v", err)
	}
	var actual []aispeech.StreamEvent
	err = provider.Stream(ctx, pcmInput(), aispeech.StreamOptions{SampleRate: 8000, Language: "en-GB", Prompt: " go-a\n\n go-b "}, func(event aispeech.StreamEvent) error {
		actual = append(actual, event)
		return nil
	})
	want := []aispeech.StreamEvent{
		{Type: aispeech.TranscriptDelta, Text: "go-stable"},
		{Type: aispeech.PartialTranscript, Text: "go-draft"},
		{Type: aispeech.TranscriptDelta, Text: "go-tail"},
		{Type: aispeech.FinalTranscript, Text: "go-stable go-tail"},
	}
	if err != nil || engine.started || engine.stops != 2 || engine.streamSamples != 3 ||
		engine.streamOptions != (Options{Language: "en", Keywords: " go-a\n\n go-b "}) || !reflect.DeepEqual(actual, want) || !provider.AppendOnly() {
		t.Fatalf("resumed session carried stale audio or lost timing/text: %+v %v", actual, err)
	}
}

func TestWhistleRejectsReuseAfterFailedCleanup(t *testing.T) {
	engine := &fixture{stopError: errors.New("go-engine-reset-failed")}
	p := providerFor(t, Config{}, engine)
	failed := errors.New("go-view-closed")
	if err := p.Stream(t.Context(), pcmInput(), aispeech.StreamOptions{}, func(aispeech.StreamEvent) error { return failed }); !errors.Is(err, failed) {
		t.Fatalf("unexpected stream termination: %v", err)
	}
	if err := p.Stream(t.Context(), pcmInput(), aispeech.StreamOptions{}, func(aispeech.StreamEvent) error { return nil }); !errors.Is(err, ErrEngine) {
		t.Fatalf("engine was reused without cleanup: %v", err)
	}
}
