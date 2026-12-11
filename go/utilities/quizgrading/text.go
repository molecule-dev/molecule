package quizgrading

import (
	"strings"
	"unicode"
	"unicode/utf16"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/unicode/norm"
)

// TextMatch controls normalization, with each omitted setting enabled.
type TextMatch struct {
	CaseInsensitive    *bool `json:"caseInsensitive,omitempty"`
	Trim               *bool `json:"trim,omitempty"`
	CollapseWhitespace *bool `json:"collapseWhitespace,omitempty"`
	AccentFold         *bool `json:"accentFold,omitempty"`
}

// FuzzyMatch controls normalization and the maximum edit distance.
type FuzzyMatch struct {
	TextMatch
	MaxEditDistance int `json:"maxEditDistance,omitempty"`
}

func enabled(value *bool) bool { return value == nil || *value }

func isSpace(char rune) bool { return char != '\u0085' && unicode.IsSpace(char) || char == '\uFEFF' }

// NormalizeText applies JavaScript-compatible whitespace and accent normalization.
func NormalizeText(text string, options TextMatch) string {
	if enabled(options.Trim) {
		text = strings.TrimFunc(text, isSpace)
	}
	if enabled(options.CollapseWhitespace) {
		var normalized strings.Builder
		space := false
		for _, char := range text {
			if !isSpace(char) {
				space = false
				normalized.WriteRune(char)
			} else if !space {
				space = true
				normalized.WriteByte(' ')
			}
		}
		text = normalized.String()
	}
	if enabled(options.CaseInsensitive) {
		text = cases.Lower(language.Und).String(text)
	}
	if enabled(options.AccentFold) {
		text = strings.Map(func(char rune) rune {
			if char >= '\u0300' && char <= '\u036f' {
				return -1
			}
			return char
		}, norm.NFD.String(text))
	}
	return text
}

func matchText(answer string, accepted []string, options TextMatch, limit int) score {
	answer = NormalizeText(answer, options)
	if answer == "" {
		return zero
	}
	fuzzy := false
	for _, candidate := range accepted {
		candidate = NormalizeText(candidate, options)
		if candidate == answer {
			return full
		}
		if limit > 0 && !fuzzy && distance(candidate, answer, limit) <= limit {
			fuzzy = true
		}
	}
	if fuzzy {
		return score{1, "correct.fuzzy"}
	}
	return zero
}

// EditDistance reports Levenshtein distance in UTF-16 code units.
func EditDistance(left, right string) int {
	return distance(left, right, max(len(left), len(right)))
}

func distance(left, right string, limit int) int {
	if left == right {
		return 0
	}
	a, b := utf16.Encode([]rune(left)), utf16.Encode([]rune(right))
	if len(a) < len(b) {
		a, b = b, a
	}
	if len(a)-len(b) > limit || len(b) == 0 {
		return len(a)
	}
	outside := limit + 1
	previous, current := make([]int, len(b)+1), make([]int, len(b)+1)
	for index := range previous {
		previous[index] = index
	}
	for y, left := range a {
		start, end := max(1, y+1-limit), min(len(b), y+1+limit)
		current[0] = y + 1
		if start > 1 {
			current[start-1] = outside
		}
		best := current[start-1]
		for x := start; x <= end; x++ {
			cost := 0
			if left != b[x-1] {
				cost = 1
			}
			current[x] = min(previous[x]+1, current[x-1]+1, previous[x-1]+cost)
			best = min(best, current[x])
		}
		if end < len(b) {
			current[end+1] = outside
		}
		if best > limit {
			return outside
		}
		previous, current = current, previous
	}
	return previous[len(b)]
}
