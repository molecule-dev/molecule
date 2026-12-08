// Package aispeech defines speech synthesis, transcription, and streaming capabilities.
package aispeech

import (
	"context"
	"io"
)

const Category = "ai-speech"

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
}

type StreamEvent struct {
	Type  string `json:"type"`
	Text  string `json:"text"`
	Words []Word `json:"words,omitempty"`
}

const (
	PartialTranscript = "partial"
	FinalTranscript   = "final"
	TranscriptDelta   = "delta"
	TranscriptTurnEnd = "turn-end"
)

type StreamingTranscriber interface {
	// Stream receives PCM16 little-endian mono chunks until the caller closes audio.
	// Returning an error from emit cancels the stream.
	Stream(context.Context, <-chan []byte, StreamOptions, func(StreamEvent) error) error
	AppendOnly() bool
}

type Translator interface {
	Translate(context.Context, AudioInput) (Transcript, error)
}
