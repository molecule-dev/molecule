// Package translatewire preserves literal substrings across markup-aware translation.
package translatewire

import (
	"cmp"
	"encoding/json"
	"errors"
	"html"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/translation"
)

var escaped = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

// Masker prepares literal token matching and chooses the vendor's no-translate tag.
type Masker struct {
	protect      *regexp.Regexp
	envelope     *regexp.Regexp
	open, close  string
	callerMarkup bool
	plain        bool
	strictPlain  bool
}

// Masked pairs a wire value with the originals referenced by its placeholders.
type Masked struct {
	Wire      string
	Units     int64
	originals []string
	offset    int
}

// NewMasker validates a bounded protection list and the vendor's markup convention.
func NewMasker(request translation.Request, vendor string) (Masker, error) {
	if request.TagHandling != "" && request.TagHandling != "xml" && request.TagHandling != "html" {
		return Masker{}, errors.New("translation: invalid protected substrings or markup mode")
	}
	masker := Masker{open: "<x>", close: "</x>", envelope: regexp.MustCompile(`<x>(\s*)(\d+)(\s*)</x>`), callerMarkup: request.TagHandling != ""}
	if vendor == "google" {
		masker.open, masker.close = `<span translate="no">`, "</span>"
		masker.envelope = regexp.MustCompile(`(?i)<span\s+translate\s*=\s*["']no["']\s*>(\s*)(\d+)(\s*)</span>`)
	}
	if vendor == "amazon" {
		masker.open, masker.close, masker.plain = "{{", "}}", true
		masker.envelope = regexp.MustCompile(`\{\{(\s*)(\d+)(\s*)\}\}`)
	}
	if vendor == "llm" {
		masker.open, masker.close, masker.plain, masker.strictPlain = "⟦", "⟧", true, true
		masker.envelope = regexp.MustCompile(`⟦()(\d+)()⟧`)
	}
	var extras []string
	if masker.strictPlain {
		extras = []string{`⟦\d+⟧`}
	}
	var err error
	masker.protect, err = protectPattern(request.Protect, extras)
	return masker, err
}

func protectPattern(tokens, extra []string) (*regexp.Regexp, error) {
	if len(tokens) > 256 {
		return nil, errors.New("translation: too many protected substrings")
	}
	patterns := make([]string, 0, len(tokens)+len(extra))
	for _, token := range tokens {
		if len(token) > 4096 || !utf8.ValidString(token) {
			return nil, errors.New("translation: protected substring exceeds size or encoding limits")
		}
		if token != "" {
			patterns = append(patterns, regexp.QuoteMeta(token))
		}
	}
	slices.SortStableFunc(patterns, func(a, b string) int { return cmp.Compare(len(b), len(a)) })
	patterns = append(patterns, extra...)
	if len(patterns) == 0 {
		return nil, nil
	}
	pattern, err := regexp.Compile(strings.Join(patterns, "|"))
	if err != nil {
		return nil, errors.New("translation: protected substring matcher exceeds supported limits")
	}
	return pattern, nil
}

func (m Masker) HasProtectedValues() bool { return m.protect != nil }

func (m Masker) Mask(text string) (Masked, error) {
	if !utf8.ValidString(text) || !m.plain && m.protect != nil && m.callerMarkup && m.envelope.MatchString(text) {
		return Masked{}, errors.New("translation: text contains invalid UTF-8 or reserved placeholder markup")
	}
	units := UTF16Units(text)
	encode := func(value string) string {
		if m.callerMarkup || m.plain {
			return value
		}
		return escaped.Replace(value)
	}
	if m.protect == nil {
		return Masked{Wire: encode(text), Units: units}, nil
	}
	result := Masked{Units: units}
	if m.plain && !m.strictPlain {
		for _, token := range m.envelope.FindAllStringSubmatch(text, -1) {
			index, err := strconv.Atoi(token[2])
			if err != nil || index > 1<<30 {
				return Masked{}, errors.New("translation: numeric placeholder exceeds the supported range")
			}
			result.offset = max(result.offset, index+1)
		}
	}
	var output strings.Builder
	start := 0
	for _, token := range m.protect.FindAllStringIndex(text, -1) {
		output.WriteString(encode(text[start:token[0]]))
		output.WriteString(m.open)
		output.WriteString(strconv.Itoa(result.offset + len(result.originals)))
		output.WriteString(m.close)
		result.originals = append(result.originals, text[token[0]:token[1]])
		start = token[1]
	}
	output.WriteString(encode(text[start:]))
	result.Wire = output.String()
	return result, nil
}

func (m Masker) Restore(text string, source Masked) (string, error) {
	decode := func(value string) string {
		if m.callerMarkup || m.plain {
			return value
		}
		return html.UnescapeString(value)
	}
	if len(source.originals) == 0 && !m.strictPlain {
		return decode(text), nil
	}
	var output strings.Builder
	seen := make([]bool, len(source.originals))
	start := 0
	for _, token := range m.envelope.FindAllStringSubmatchIndex(text, -1) {
		index, err := strconv.Atoi(text[token[4]:token[5]])
		index -= source.offset
		if m.plain && !m.strictPlain && (err != nil || index < 0 || index >= len(seen)) {
			continue
		}
		if err != nil || index < 0 || index >= len(seen) || seen[index] || m.strictPlain && text[token[4]:token[5]] != strconv.Itoa(index) {
			return "", translation.ErrPlaceholder
		}
		seen[index] = true
		output.WriteString(decode(text[start:token[0]]))
		if !m.plain {
			output.WriteString(text[token[2]:token[3]])
		}
		output.WriteString(source.originals[index])
		if !m.plain {
			output.WriteString(text[token[6]:token[7]])
		}
		start = token[1]
	}
	if slices.Contains(seen, false) {
		return "", translation.ErrPlaceholder
	}
	output.WriteString(decode(text[start:]))
	return output.String(), nil
}

// Batch snapshots text into bounded vendor requests by count, JSON size, and optional input units.
func Batch(texts []string, batchLimit, byteLimit int, unitLimit int64, prepare func(string) (Masked, error)) ([][]Masked, error) {
	var result [][]Masked
	batch := make([]Masked, 0, min(len(texts), batchLimit))
	size := 0
	var units int64
	for _, text := range texts {
		if len(text) > byteLimit {
			return nil, errors.New("translation: text exceeds the provider request limit")
		}
		masked, err := prepare(text)
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(masked.Wire)
		if err != nil {
			return nil, err
		}
		bytes := len(encoded) + 1
		if bytes > byteLimit {
			return nil, errors.New("translation: text exceeds the provider request limit")
		}
		if len(batch) == batchLimit || size+bytes > byteLimit || len(batch) != 0 && unitLimit > 0 && units+masked.Units > unitLimit {
			result = append(result, batch)
			batch, size, units = make([]Masked, 0, batchLimit), 0, 0
		}
		batch = append(batch, masked)
		size += bytes
		units += masked.Units
	}
	if len(batch) != 0 {
		result = append(result, batch)
	}
	return result, nil
}
