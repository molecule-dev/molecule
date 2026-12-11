package conformance_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/aispeech/elevenlabs"
	"github.com/molecule-dev/molecule/go/bonds/aispeech/openai"
	"github.com/molecule-dev/molecule/go/core/aispeech"
)

func TestOpenAISpeechProtocol(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("OpenAI speech authorization or method did not match")
		}
		switch r.URL.Path {
		case "/v1/audio/speech":
			var input struct {
				Input, Model, Voice, Instructions string
				Format                            string `json:"response_format"`
				Speed                             float64
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Input != "go-spoken" || input.Model != "go-tts" ||
				input.Voice != "go-voice" || input.Instructions != "go-calm" || input.Format != "wav" || input.Speed != 0.8 {
				t.Error("OpenAI speech settings did not preserve format, voice, or instructions")
			}
			_, _ = w.Write([]byte("go-audio-bytes"))
		case "/v1/audio/transcriptions", "/v1/audio/translations":
			if r.ParseMultipartForm(1<<20) != nil || r.FormValue("model") != "go-whisper" || r.FormValue("prompt") != "go-audio-prompt" || r.FormValue("temperature") != "0.2" {
				t.Error("OpenAI speech multipart options did not match")
			}
			file, header, err := r.FormFile("file")
			if err != nil {
				t.Error("OpenAI speech multipart was missing audio")
			} else {
				content, _ := io.ReadAll(file)
				_ = file.Close()
				if string(content) != "go-audio-bytes" || header.Filename != "go-fixture.wav" {
					t.Error("OpenAI speech multipart changed audio or filename")
				}
			}
			if r.URL.Path == "/v1/audio/translations" {
				if r.FormValue("response_format") != "text" || r.FormValue("language") != "" {
					t.Error("OpenAI translation request did not use the requested plain-text form")
				}
				_, _ = w.Write([]byte("go-translated"))
				return
			}
			if r.FormValue("response_format") != "verbose_json" || r.FormValue("language") != "en" ||
				!slices.Equal(r.MultipartForm.Value["timestamp_granularities[]"], []string{"word", "segment"}) {
				t.Error("OpenAI transcription omitted word and segment timestamps")
			}
			_, _ = w.Write([]byte(`{"text":"go-transcribed","language":"english","duration":1.25,"segments":[{"id":0,"start":0,"end":1.25,"text":"go-transcribed"}],"words":[{"word":"go-transcribed","start":0,"end":1.25}]}`))
		default:
			t.Error("unexpected OpenAI speech path")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	p, err := openai.New(openai.Config{APIKey: "go-fixture", BaseURL: server.URL + "/v1", TTSModel: "go-tts", STTModel: "go-whisper", Voice: "go-voice", Format: "wav", Speed: 0.8})
	if err != nil {
		t.Fatal("could not initialize OpenAI speech fixture")
	}
	audio, err := p.Synthesize(t.Context(), aispeech.Synthesis{Input: "go-spoken", Instructions: "go-calm"})
	if err != nil || audio.ContentType != "audio/wav" || string(audio.Audio) != "go-audio-bytes" {
		t.Fatal("OpenAI synthesis did not preserve raw audio")
	}
	temperature := 0.2
	input := aispeech.AudioInput{Audio: audio.Audio, Filename: "go-fixture.wav", Prompt: "go-audio-prompt", Temperature: &temperature}
	transcript, err := p.Transcribe(t.Context(), aispeech.Transcription{AudioInput: input, Language: "en", TimestampGranularity: "both"})
	if err != nil || transcript.Text != "go-transcribed" || transcript.Duration == nil || *transcript.Duration != 1.25 || len(transcript.Words) != 1 || len(transcript.Segments) != 1 {
		t.Fatal("OpenAI transcription response did not normalize timing metadata")
	}
	input.ResponseFormat = "text"
	text, err := p.Translate(t.Context(), input)
	if err != nil || text.Text != "go-translated" {
		t.Fatal("OpenAI translation did not preserve plain-text output")
	}
	if _, err := p.Transcribe(t.Context(), aispeech.Transcription{AudioInput: input, Diarize: true}); !errors.Is(err, openai.ErrUnsupported) {
		t.Fatal("unsupported diarization was silently accepted")
	}
	input.Filename = "../go-private.wav"
	if _, err := p.Translate(t.Context(), input); !errors.Is(err, openai.ErrInput) {
		t.Fatal("filename traversal was passed to the vendor")
	}
}

func TestElevenLabsSpeechProtocol(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Xi-Api-Key") != "go-fixture" {
			t.Error("ElevenLabs authorization did not match")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/voices":
			_, _ = w.Write([]byte(`{"voices":[{"voice_id":"go-voice","name":"Go Voice","category":"premade","labels":{"accent":"go-fixture"},"preview_url":"https://go.invalid/go-preview"}]}`))
		case "POST /v1/text-to-speech/go-voice", "POST /v1/text-to-speech/go-voice/stream":
			var input struct {
				Text     string
				Model    string `json:"model_id"`
				Language string `json:"language_code"`
				Settings struct {
					Stability  float64
					Boost      bool    `json:"use_speaker_boost"`
					Similarity float64 `json:"similarity_boost"`
				} `json:"voice_settings"`
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Text != "go-spoken" || input.Model != "go-eleven" || input.Language != "en" ||
				input.Settings.Stability != 0.5 || input.Settings.Similarity != 0.75 || !input.Settings.Boost || r.URL.Query().Get("output_format") != "pcm_24000" {
				t.Error("ElevenLabs request changed default or selected voice settings")
			}
			_, _ = w.Write([]byte("go-audio"))
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			_, _ = w.Write([]byte("-buffer"))
		default:
			t.Error("unexpected ElevenLabs voice endpoint")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	p, err := elevenlabs.New(elevenlabs.Config{APIKey: "go-fixture", BaseURL: server.URL, VoiceID: "go-voice", Model: "go-eleven", Format: "pcm_24000"})
	if err != nil {
		t.Fatal("could not initialize ElevenLabs speech fixture")
	}
	voices, err := p.ListVoices(t.Context())
	if err != nil || len(voices) != 1 || voices[0].ID != "go-voice" || voices[0].Labels["accent"] != "go-fixture" {
		t.Fatal("ElevenLabs voice metadata changed")
	}
	boost := true
	input := aispeech.Speech{Text: "go-spoken", LanguageCode: "en", UseSpeakerBoost: &boost}
	audio, err := p.SynthesizeSpeech(t.Context(), input)
	if err != nil || string(audio.Audio) != "go-audio-buffer" || audio.ContentType != "audio/pcm" {
		t.Fatal("ElevenLabs synthesis lost audio or MIME format")
	}
	stream, err := p.SynthesizeStream(t.Context(), input)
	if err != nil {
		t.Fatal("ElevenLabs did not open a streaming response")
	}
	data, err := io.ReadAll(stream)
	_ = stream.Close()
	if err != nil || !bytes.Equal(data, audio.Audio) {
		t.Fatal("ElevenLabs streaming did not preserve the audio bytes")
	}
}

func TestOpenAISpeechLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SPEECH_VENDOR") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("OpenAI speech verification is opt-in")
	}
	p, err := openai.New(openai.Config{Timeout: 45 * time.Second})
	if err != nil {
		t.Fatal("could not initialize configured OpenAI speech provider")
	}
	audio, err := p.Synthesize(t.Context(), aispeech.Synthesis{Input: "Go speech verification is ready.", ResponseFormat: "wav"})
	if err != nil || len(audio.Audio) < 44 || string(audio.Audio[:4]) != "RIFF" {
		t.Fatalf("OpenAI WAV synthesis was unavailable: %v", err)
	}
	result, err := p.Transcribe(t.Context(), aispeech.Transcription{AudioInput: aispeech.AudioInput{Audio: audio.Audio, Filename: "go-synthetic.wav"}, Language: "en"})
	if err != nil || !strings.Contains(strings.ToLower(result.Text), "verification") {
		t.Fatalf("OpenAI could not transcribe the isolated synthetic fixture: %v", err)
	}
	translated, err := p.Translate(t.Context(), aispeech.AudioInput{Audio: audio.Audio, Filename: "go-synthetic.wav"})
	if err != nil || !strings.Contains(strings.ToLower(translated.Text), "verification") {
		t.Fatalf("OpenAI could not translate the isolated synthetic fixture: %v", err)
	}
}

func TestElevenLabsSpeechLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SPEECH_VENDOR") != "1" || os.Getenv("ELEVENLABS_API_KEY") == "" {
		t.Skip("ElevenLabs speech verification is opt-in")
	}
	p, err := elevenlabs.New(elevenlabs.Config{Timeout: 30 * time.Second})
	if err != nil {
		t.Fatal("could not initialize configured ElevenLabs speech provider")
	}
	voices, err := p.ListVoices(t.Context())
	if err != nil || len(voices) == 0 {
		t.Fatalf("ElevenLabs voice catalog was unavailable: %v", err)
	}
	audio, err := p.SynthesizeSpeech(t.Context(), aispeech.Speech{Text: "Go speech verification is ready."})
	if err != nil || len(audio.Audio) < 100 || audio.ContentType != "audio/mpeg" {
		t.Fatalf("ElevenLabs synthetic voice fixture could not be generated: %v", err)
	}
	stream, err := p.SynthesizeStream(t.Context(), aispeech.Speech{Text: "Go stream verified."})
	if err != nil {
		t.Fatalf("ElevenLabs synthetic voice stream could not start: %v", err)
	}
	defer stream.Close()
	if n, err := io.Copy(io.Discard, io.LimitReader(stream, 1<<20)); err != nil || n < 100 {
		t.Fatal("ElevenLabs synthetic stream did not deliver usable audio")
	}
}
