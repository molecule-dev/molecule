package aispeech

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type named string

func (n named) Name() string { return string(n) }

type transcriptOnly string

func (p transcriptOnly) Name() string { return string(p) }
func (transcriptOnly) Transcribe(context.Context, Transcription) (Transcript, error) {
	return Transcript{Text: "go-transcript"}, nil
}

func TestSpeechStreamingEventWire(t *testing.T) {
	for _, fixture := range []struct {
		event StreamEvent
		want  string
	}{
		{StreamEvent{Type: PartialTranscript, Text: ""}, `{"type":"partial","text":""}`},
		{StreamEvent{Type: TranscriptDelta, Text: "go-delta"}, `{"type":"delta","text":"go-delta"}`},
		{StreamEvent{Type: FinalTranscript, Text: "go-final", Words: []Word{{Word: "go", Start: 0.1, End: 1, Speaker: "speaker_0"}}},
			`{"type":"final","text":"go-final","words":[{"word":"go","start":0.1,"end":1,"speaker":"speaker_0"}]}`},
		{StreamEvent{Type: TranscriptTurnEnd}, `{"type":"turn-end"}`},
		{StreamEvent{Type: TranscriptError, Message: "go-stream-failed"}, `{"type":"error","message":"go-stream-failed"}`},
	} {
		data, err := json.Marshal(fixture.event)
		if err != nil || string(data) != fixture.want {
			t.Fatal("typed transcription event did not match its canonical wire shape")
		}
	}
	if _, err := json.Marshal(StreamEvent{Type: "go-unknown-event"}); err == nil {
		t.Fatal("unknown transcription event was serialized")
	}
}

func TestSpeechRegistryRequiresRealCapability(t *testing.T) {
	ctx := t.Context()
	registry := new(bond.Registry)
	if HasProvider(registry) || HasProvider(nil) {
		t.Fatal("empty speech registry looked configured")
	}
	if _, err := RequireProvider(registry); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("missing provider: %v", err)
	}
	if err := SetProvider(registry, named("go-no-capability")); !errors.Is(err, ErrCapability) {
		t.Fatalf("name-only provider was accepted: %v", err)
	}
	if err := SetProvider(registry, transcriptOnly("go-first")); err != nil {
		t.Fatal(err)
	}
	if err := bond.Replace(registry, Category, transcriptOnly("go-second")); err != nil {
		t.Fatal(err)
	}
	registered, err := RequireProvider(registry)
	if err != nil || registered.Name() != "go-second" || !HasProvider(registry) {
		t.Fatalf("shared registry did not retain the second speech provider: %v", err)
	}
	backend, ok := registered.(Transcriber)
	if !ok {
		t.Fatal("lost the provider's typed capability")
	}
	out, err := backend.Transcribe(ctx, Transcription{})
	if err != nil || out.Text != "go-transcript" {
		t.Fatalf("speech dispatch: %+v %v", out, err)
	}
	if _, ok := registered.(Synthesizer); ok {
		t.Fatal("provider announced synthesis despite lacking that capability")
	}
}
