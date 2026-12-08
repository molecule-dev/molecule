// Package aispeech defines speech synthesis, transcription, and streaming capabilities.
package aispeech

import (
	"context"
	"encoding/json"
	"errors"
	"io"
)

const Category = "ai-speech"

type Config struct {
	APIKey, BaseURL, DefaultModel    string
	DefaultTTSModel, DefaultSTTModel string
	DefaultVoice, DefaultVoiceID     string
}

type Synthesis struct {
	Input          string
	Voice          string
	Model          string
	ResponseFormat string
	Speed          *float64
	Instructions   string
}

type Synthesized struct {
	Audio       []byte `json:"audio"`
	ContentType string `json:"contentType"`
}

type Speech struct {
	Text            string
	VoiceID         string
	Model           string
	OutputFormat    string
	Stability       *float64
	SimilarityBoost *float64
	Style           *float64
	UseSpeakerBoost *bool
	Speed           *float64
	LanguageCode    string
}

type Voice struct {
	ID         string            `json:"voiceId"`
	Name       string            `json:"name"`
	Category   string            `json:"category,omitempty"`
	Labels     map[string]string `json:"labels,omitempty"`
	Languages  []string          `json:"languages,omitempty"`
	PreviewURL string            `json:"previewUrl,omitempty"`
}

type AudioInput struct {
	Audio          []byte
	Filename       string
	Model          string
	Prompt         string
	Temperature    *float64
	ResponseFormat string
}

type Transcription struct {
	AudioInput
	Language             string
	TimestampGranularity string
	Diarize              bool
	MaxSpeakers          int
}

type Segment struct {
	ID      int     `json:"id"`
	Start   float64 `json:"start"`
	End     float64 `json:"end"`
	Text    string  `json:"text"`
	Speaker string  `json:"speaker,omitempty"`
}

type Word struct {
	Word    string  `json:"word"`
	Start   float64 `json:"start"`
	End     float64 `json:"end"`
	Speaker string  `json:"speaker,omitempty"`
}

type Transcript struct {
	Text     string    `json:"text"`
	Language string    `json:"language,omitempty"`
	Duration *float64  `json:"duration,omitempty"`
	Segments []Segment `json:"segments,omitempty"`
	Words    []Word    `json:"words,omitempty"`
}

type Synthesizer interface {
	Name() string
	Synthesize(context.Context, Synthesis) (Synthesized, error)
}

type VoiceSynthesizer interface {
	Name() string
	SynthesizeSpeech(context.Context, Speech) (Synthesized, error)
	ListVoices(context.Context) ([]Voice, error)
}

type StreamingSynthesizer interface {
	// Close the returned reader to release the vendor connection.
	SynthesizeStream(context.Context, Speech) (io.ReadCloser, error)
}

type Transcriber interface {
	Name() string
	Transcribe(context.Context, Transcription) (Transcript, error)
}

type Diarization struct {
	Audio       []byte
	Filename    string
	MaxSpeakers int
}

type SpeakerSegment struct {
	Start   float64 `json:"start"`
	End     float64 `json:"end"`
	Speaker string  `json:"speaker"`
}

type Diarizer interface {
	Name() string
	Diarize(context.Context, Diarization) ([]SpeakerSegment, error)
}

type StreamOptions struct {
	SampleRate int
	Language   string
	Model      string
	Prompt     string
	Diarize    *bool
}

type StreamEvent struct {
	Type    string `json:"type"`
	Text    string `json:"text"`
	Words   []Word `json:"words,omitempty"`
	Message string `json:"message,omitempty"`
}

const (
	PartialTranscript = "partial"
	FinalTranscript   = "final"
	TranscriptDelta   = "delta"
	TranscriptTurnEnd = "turn-end"
	TranscriptError   = "error"
)

func (event StreamEvent) MarshalJSON() ([]byte, error) {
	switch event.Type {
	case TranscriptTurnEnd:
		return json.Marshal(struct {
			Type string `json:"type"`
		}{event.Type})
	case TranscriptError:
		return json.Marshal(struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		}{event.Type, event.Message})
	case PartialTranscript, TranscriptDelta:
		return json.Marshal(struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}{event.Type, event.Text})
	case FinalTranscript:
		return json.Marshal(struct {
			Type  string `json:"type"`
			Text  string `json:"text"`
			Words []Word `json:"words,omitempty"`
		}{event.Type, event.Text, event.Words})
	default:
		return nil, errors.New("speech: unknown transcription event type")
	}
}

type StreamingTranscriber interface {
	// Stream receives PCM16 little-endian mono chunks until the caller closes audio.
	// Returning an error from emit cancels the stream.
	Stream(context.Context, <-chan []byte, StreamOptions, func(StreamEvent) error) error
	AppendOnly() bool
}

type Translator interface {
	Translate(context.Context, AudioInput) (Transcript, error)
}
