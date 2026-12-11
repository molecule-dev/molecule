package llm

import (
	"context"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/google"
	speechopenai "github.com/molecule-dev/molecule/go/bonds/aispeech/openai"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixture func(context.Context, ai.Chat, ai.Emit) error

func (fixture) Name() string { return "go-chat-fixture" }
func (f fixture) Chat(ctx context.Context, input ai.Chat, emit ai.Emit) error {
	return f(ctx, input, emit)
}

func TestLLMSpeechDiarizationAndAudioContract(t *testing.T) {
	registry := new(bond.Registry)
	model := fixture(func(_ context.Context, chat ai.Chat, emit ai.Emit) error {
		if chat.Model != "go-request-model" || chat.Temperature != nil || chat.MaxTokens != 1024 || len(chat.Messages) != 2 {
			t.Fatalf("chat request options: %+v", chat)
		}
		system, user := chat.Messages[0], chat.Messages[1]
		if system.Role != ai.System || system.Text == nil || !strings.Contains(*system.Text, "There are at most 2 speakers") ||
			!strings.Contains(*system.Text, "go-instructions") || user.Role != ai.User || len(user.Blocks) != 2 ||
			user.Blocks[0].Type != "audio" || user.Blocks[0].MediaType != "audio/ogg" || user.Blocks[0].Data != "AQID" ||
			!strings.Contains(user.Blocks[1].Text, `"en"`) || !strings.Contains(user.Blocks[1].Text, "go-hint") {
			t.Fatal("transcription request lost the audio or its hints")
		}
		const marker = "\x60\x60\x60"
		for _, event := range []ai.Event{
			{Type: "text", Content: marker + "text\n**speaker-01**: First"},
			{Type: "text", Content: "\ncontinued\nSpeaker 2: Next\n" + marker},
			{Type: "done"},
		} {
			if err := emit(event); err != nil {
				return err
			}
		}
		return nil
	})
	if err := bond.Replace[ai.Provider](registry, ai.Category, model); err != nil {
		t.Fatal(err)
	}
	p, err := New(Config{Registry: registry, Model: "go-default", Language: "en", Instructions: "go-instructions"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := p.Transcribe(t.Context(), aispeech.Transcription{
		AudioInput: aispeech.AudioInput{Audio: []byte{1, 2, 3}, Filename: "go-speech.OPUS", Model: "go-request-model", Prompt: "go-hint"},
		Diarize:    true, MaxSpeakers: 2,
	})
	want := []aispeech.Segment{{ID: 0, Text: "First continued", Speaker: "speaker_1"}, {ID: 1, Text: "Next", Speaker: "speaker_2"}}
	if err != nil || out.Text != "First continued\nNext" || out.Language != "en" || !reflect.DeepEqual(out.Segments, want) || len(out.Words) != 0 {
		t.Fatalf("labeled transcript: %+v %v", out, err)
	}
}

func TestLLMSpeechSilentInputIncompleteAndTimedOutput(t *testing.T) {
	empty := fixture(func(_ context.Context, _ ai.Chat, emit ai.Emit) error { return emit(ai.Event{Type: "done"}) })
	p, err := New(Config{AI: empty, MaxOutputTokens: 2048})
	if err != nil {
		t.Fatal(err)
	}
	input := aispeech.Transcription{AudioInput: aispeech.AudioInput{Audio: []byte{0}, ResponseFormat: "vtt"}}
	if _, err := p.Transcribe(t.Context(), input); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("accepted timed output: %v", err)
	}
	input.ResponseFormat = "json"
	out, err := p.Transcribe(t.Context(), input)
	if err != nil || out.Text != "" || len(out.Segments) != 0 {
		t.Fatalf("silent transcript: %+v %v", out, err)
	}
	p, err = New(Config{AI: fixture(func(_ context.Context, _ ai.Chat, emit ai.Emit) error {
		return emit(ai.Event{Type: "text", Content: "go-incomplete"})
	})})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Transcribe(t.Context(), input); !errors.Is(err, ai.ErrIncomplete) {
		t.Fatalf("accepted incomplete model output: %v", err)
	}
	if _, _, labeled := ParseSpeakerLines("Speech without a label"); labeled {
		t.Fatal("assigned a speaker label to plain speech")
	}
	for _, name := range []string{"sample.wav", "go-speech.unknown", ""} {
		if AudioMediaType(name) != "audio/wav" {
			t.Fatal("unknown or absent file extension lost the WAV default")
		}
	}
}

func TestLiveGeminiSpeechThroughChat(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LLM_AUDIO") != "1" || os.Getenv("GOOGLE_AI_API_KEY") == "" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires configured Google AI and OpenAI sandbox credentials")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 75*time.Second)
	defer cancel()
	synthesizer, err := speechopenai.New(speechopenai.Config{})
	if err != nil {
		t.Fatal(err)
	}
	audio, err := synthesizer.Synthesize(ctx, aispeech.Synthesis{Input: "The harbor is bright today.", Voice: "alloy", ResponseFormat: "wav"})
	if err != nil || len(audio.Audio) < 44 || string(audio.Audio[:4]) != "RIFF" {
		t.Fatalf("generate synthetic WAV: %v", err)
	}
	model, err := google.New(google.Config{})
	if err != nil {
		t.Fatal(err)
	}
	p, err := New(Config{AI: model, Language: "en", MaxOutputTokens: 2048})
	if err != nil {
		t.Fatal(err)
	}
	out, err := p.Transcribe(ctx, aispeech.Transcription{AudioInput: aispeech.AudioInput{
		Audio: audio.Audio, Filename: "go-synthetic.wav",
	}})
	transcript := strings.ToLower(out.Text)
	if err != nil || !(strings.Contains(transcript, "harbor") || strings.Contains(transcript, "harbour")) ||
		!strings.Contains(transcript, "bright") || out.Language != "en" {
		t.Fatalf("Gemini audio chat did not transcribe the synthetic phrase: %v", err)
	}
}
