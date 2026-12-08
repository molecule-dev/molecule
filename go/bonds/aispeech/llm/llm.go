// Package llm transcribes audio using a bonded, audio-capable chat model.
package llm

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const (
	maxAudioBytes      = 12 << 20
	maxTranscriptBytes = 1 << 20
)

var (
	ErrInput       = errors.New("llm speech: invalid audio, options or response")
	ErrUnsupported = errors.New("llm speech: timestamped output requires a timed speech model")
	speakerLine    = regexp.MustCompile(`(?i)^\**\s*speaker[_\s-]?(\d+)\s*\**\s*:\s*(.*)$`)
	fencedText     = regexp.MustCompile("\\A" + "\x60\x60\x60" + "[a-zA-Z]*\\r?\\n(?s:(.*?))\\r?\\n" + "\x60\x60\x60" + "\\z")
)

type Config struct {
	AI              ai.Provider
	Registry        *bond.Registry
	Model, Language string
	Instructions    string
	MaxOutputTokens int
}

type Provider struct{ config Config }

var _ aispeech.Transcriber = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.AI == nil && config.Registry == nil || config.MaxOutputTokens < 0 || config.MaxOutputTokens > 32000 {
		return nil, ErrInput
	}
	return &Provider{config: config}, nil
}

func (*Provider) Name() string { return "llm" }

func AudioMediaType(filename string) string {
	parts := strings.Split(filename, ".")
	switch strings.ToLower(parts[len(parts)-1]) {
	case "mp3", "mpga", "mpeg":
		return "audio/mpeg"
	case "m4a", "mp4":
		return "audio/mp4"
	case "aac":
		return "audio/aac"
	case "ogg", "oga", "opus":
		return "audio/ogg"
	case "webm":
		return "audio/webm"
	case "flac":
		return "audio/flac"
	default:
		return "audio/wav"
	}
}

// ParseSpeakerLines converts line labels to segments without inventing timings.
func ParseSpeakerLines(transcript string) ([]aispeech.Segment, string, bool) {
	var segments []aispeech.Segment
	hasLabel := false
	for _, line := range strings.Split(transcript, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if matches := speakerLine.FindStringSubmatch(line); len(matches) != 0 {
			number := strings.TrimLeft(matches[1], "0")
			if number == "" {
				number = "0"
			}
			segments = append(segments, aispeech.Segment{
				ID: len(segments), Text: strings.TrimSpace(matches[2]), Speaker: "speaker_" + number,
			})
			hasLabel = true
		} else if len(segments) > 0 {
			segments[len(segments)-1].Text += " " + line
		} else {
			segments = append(segments, aispeech.Segment{Text: line})
		}
	}
	if !hasLabel {
		return nil, "", false
	}
	sentences := make([]string, len(segments))
	for i, segment := range segments {
		sentences[i] = segment.Text
	}
	return segments, strings.Join(sentences, "\n"), true
}

func systemPrompt(input aispeech.Transcription, instructions string) string {
	rules := []string{
		"You are a speech-to-text engine. Transcribe EXACTLY the words spoken in the audio.",
		"- Output only the transcript: no commentary, no markdown fences, no preamble.",
		"- Transcribe in the language spoken; do not translate, summarize or correct the speaker.",
		`- Inaudible words become a single "?" each — never guess a plausible word.`,
		"- If the audio contains no speech, return an empty response.",
	}
	if input.Diarize {
		rules = append(rules, `- Label who is speaking: start every line with "speaker_<n>: " where speakers are numbered 0, 1, 2, … in the order they first speak, and start a new line whenever the speaker changes.`)
		if input.MaxSpeakers > 0 {
			rules = append(rules, fmt.Sprintf("- There are at most %d speakers.", input.MaxSpeakers))
		}
	}
	if instructions != "" {
		rules = append(rules, "- "+instructions)
	}
	return strings.Join(rules, "\n")
}

func userPrompt(language, hint string) string {
	prompt := "Transcribe this audio."
	if language != "" {
		prompt += " The speech is expected to be in " + strconv.Quote(language) + "."
	}
	if hint != "" {
		prompt += " Context and spellings to expect: " + hint
	}
	return prompt
}

func (p *Provider) Transcribe(ctx context.Context, input aispeech.Transcription) (aispeech.Transcript, error) {
	if input.ResponseFormat == "srt" || input.ResponseFormat == "vtt" {
		return aispeech.Transcript{}, ErrUnsupported
	}
	if len(input.Audio) == 0 || len(input.Audio) > maxAudioBytes || input.MaxSpeakers < 0 ||
		input.Temperature != nil && (math.IsNaN(*input.Temperature) || math.IsInf(*input.Temperature, 0)) {
		return aispeech.Transcript{}, ErrInput
	}
	backend := p.config.AI
	if backend == nil {
		var found bool
		backend, found = bond.Get[ai.Provider](p.config.Registry, ai.Category)
		if !found {
			return aispeech.Transcript{}, ai.ErrProviderConfig
		}
	}
	language, model, maxTokens := input.Language, input.Model, p.config.MaxOutputTokens
	if model == "" {
		model = p.config.Model
	}
	if language == "" {
		language = p.config.Language
	}
	if maxTokens == 0 {
		maxTokens = max(1024, min(32000, (len(input.Audio)+63)/64))
	}
	system := systemPrompt(input, p.config.Instructions)
	var answer strings.Builder
	terminal := false
	err := backend.Chat(ctx, ai.Chat{
		Model: model, Temperature: input.Temperature, MaxTokens: maxTokens,
		Messages: []ai.Message{
			{Role: ai.System, Text: &system},
			{Role: ai.User, Blocks: []ai.Block{
				{Type: "audio", MediaType: AudioMediaType(input.Filename), Data: base64.StdEncoding.EncodeToString(input.Audio)},
				{Type: "text", Text: userPrompt(language, input.Prompt)},
			}},
		},
	}, func(event ai.Event) error {
		if terminal {
			return ai.ErrIncomplete
		}
		switch event.Type {
		case "text":
			if len(event.Content) > maxTranscriptBytes-answer.Len() {
				return ErrInput
			}
			answer.WriteString(event.Content)
		case "done":
			terminal = true
		case "error":
			return ai.ErrProvider
		}
		return nil
	})
	if err != nil {
		return aispeech.Transcript{}, err
	}
	if !terminal {
		return aispeech.Transcript{}, ai.ErrIncomplete
	}
	transcript := strings.TrimSpace(answer.String())
	if matches := fencedText.FindStringSubmatch(transcript); len(matches) != 0 {
		transcript = matches[1]
	}
	result := aispeech.Transcript{Text: transcript, Language: language}
	if input.Diarize {
		if segments, text, ok := ParseSpeakerLines(transcript); ok {
			result.Text, result.Segments = text, segments
		}
	}
	return result, nil
}
