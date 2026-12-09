// Package journal manages private journal entries, linked moods and exports.
package journal

import (
	"errors"
	"math"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var (
	ErrNotFound   = errors.New("journal: entry not found")
	ErrFormat     = errors.New("journal: unsupported export format")
	ErrExportSize = errors.New("journal: export exceeds the size limit")
	ErrEncryption = errors.New("journal: protected body is unavailable")
)

type InputError struct {
	Field string
}

func (*InputError) Error() string { return "journal: invalid entry field" }

type Mood string

const (
	Radiant    Mood = "radiant"
	Good       Mood = "good"
	Neutral    Mood = "neutral"
	Low        Mood = "low"
	Struggling Mood = "struggling"
)

var moods = [...]Mood{Struggling, Low, Neutral, Good, Radiant}

func (m Mood) Score() int {
	for index, value := range moods {
		if m == value {
			return index + 1
		}
	}
	return 0
}

func MoodByScore(score int) Mood { return moods[min(5, max(1, score))-1] }

// LevelByScore rounds a raw score to its closest mood. An absent or invalid
// score has the neutral mood.
func LevelByScore(score *float64) Mood {
	if score == nil || math.IsNaN(*score) {
		return Neutral
	}
	return MoodByScore(int(math.Round(min(5, max(1, *score)))))
}

// NormalizeScore maps the range 1 to 5 onto the range 0 to 1 for charts.
func NormalizeScore(score *float64) float64 {
	if score == nil || math.IsNaN(*score) {
		return 0.5
	}
	return min(1, max(0, (*score-1)/4))
}

type Entry struct {
	ID        string   `json:"id"`
	Date      string   `json:"date"`
	Title     string   `json:"title"`
	Preview   string   `json:"preview"`
	Body      string   `json:"body"`
	Mood      Mood     `json:"mood"`
	Tags      []string `json:"tags"`
	WordCount int      `json:"word_count"`
	AISummary *string  `json:"ai_summary"`
	AIThemes  []string `json:"ai_themes"`
	Prompt    *string  `json:"prompt"`
}

type Input struct {
	Mood      resourcewire.Optional[*Mood]    `json:"mood"`
	Title     resourcewire.Optional[*string]  `json:"title"`
	Body      resourcewire.Optional[*string]  `json:"body"`
	Tags      resourcewire.Optional[[]string] `json:"tags"`
	Prompt    resourcewire.Optional[*string]  `json:"prompt_id"`
	WrittenAt resourcewire.Optional[*string]  `json:"written_at"`
}

func (input Input) validate(create bool) (time.Time, error) {
	if (input.Mood.Set || create && input.Mood.Value != nil) && (input.Mood.Value == nil || input.Mood.Value.Score() == 0) {
		return time.Time{}, &InputError{Field: "mood"}
	}
	if (input.Title.Set || create && input.Title.Value != nil) && (input.Title.Value == nil || !textLength(*input.Title.Value, 0, 240)) {
		return time.Time{}, &InputError{Field: "title"}
	}
	if (create || input.Body.Set) && (input.Body.Value == nil || !textLength(*input.Body.Value, 1, 50_000)) {
		return time.Time{}, &InputError{Field: "body"}
	}
	if input.Tags.Set || create && input.Tags.Value != nil {
		if input.Tags.Value == nil || len(input.Tags.Value) > 50 {
			return time.Time{}, &InputError{Field: "tags"}
		}
		for _, tag := range input.Tags.Value {
			if !textLength(tag, 1, 64) {
				return time.Time{}, &InputError{Field: "tags"}
			}
		}
	}
	if (input.Prompt.Set || create && input.Prompt.Value != nil) && (input.Prompt.Value == nil || !uuid.Valid(*input.Prompt.Value)) {
		return time.Time{}, &InputError{Field: "prompt_id"}
	}
	if !input.WrittenAt.Set && !(create && input.WrittenAt.Value != nil) {
		return time.Time{}, nil
	}
	if input.WrittenAt.Value == nil {
		return time.Time{}, &InputError{Field: "written_at"}
	}
	value := *input.WrittenAt.Value
	if value == "" {
		return time.Time{}, nil
	}
	date, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		date, err = time.Parse(time.DateOnly, value)
	}
	if err != nil || date.UTC().Year() < 1 || date.UTC().Year() >= 10000 {
		return time.Time{}, &InputError{Field: "written_at"}
	}
	return date.UTC().Truncate(time.Millisecond), nil
}

func textLength(value string, low, high int) bool {
	if strings.ContainsRune(value, 0) {
		return false
	}
	length := len(utf16.Encode([]rune(value)))
	return length >= low && length <= high
}

func words(value string) []string {
	return strings.FieldsFunc(value, validation.JavaScriptWhitespace)
}

func preview(value string) string {
	collapsed := strings.Join(words(value), " ")
	units := utf16.Encode([]rune(collapsed))
	if len(units) <= 200 {
		return collapsed
	}
	return string(utf16.Decode(units[:197])) + "…"
}
