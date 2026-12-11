package madlad

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/molecule-dev/molecule/go/internal/translatewire"
)

type markerForm struct {
	open, close string
	find        *regexp.Regexp
}

var markerForms = [...]markerForm{
	{"[", "]", regexp.MustCompile(`\[\s*(\d+)\s*\]`)},
	{"<x", "/>", regexp.MustCompile(`<\s*x\s*(\d+)\s*/?\s*>`)},
	{"⟦", "⟧", regexp.MustCompile(`⟦\s*(\d+)\s*⟧`)},
}

// MarkerForm selects one of the placeholder encodings understood by MADLAD.
type MarkerForm uint8

const (
	BracketMarkers MarkerForm = iota
	XMLMarkers
	MathMarkers
)

// ProtectedText keeps the translatable pieces and protected values in order.
type ProtectedText = translatewire.SplitText

var errProtectedText = errors.New("madlad: invalid protected text or marker form")

// SplitProtected separates literals and reserved markers from translatable text.
func SplitProtected(text string, literals []string) (ProtectedText, error) {
	splitter, err := translatewire.NewSplitter(literals, markerPatterns())
	if err != nil {
		return ProtectedText{}, err
	}
	result := splitter.Split(text)
	if len(result.Originals) > 4096 {
		return ProtectedText{}, errProtectedText
	}
	return result, nil
}

// MaskWith inserts placeholders between pieces without exposing their values.
func MaskWith(text ProtectedText, form MarkerForm) (string, error) {
	if int(form) >= len(markerForms) || len(text.Pieces) != len(text.Originals)+1 {
		return "", errProtectedText
	}
	return mask(text, markerForms[form]), nil
}

// MarkersIntact reports whether every placeholder occurs exactly once.
func MarkersIntact(translated string, count int, form MarkerForm) bool {
	if count < 0 || count > 4096 || int(form) >= len(markerForms) {
		return false
	}
	_, valid := UnmaskWith(translated, make([]string, count), form)
	return valid
}

// UnmaskWith restores the values only after verifying the returned markers.
func UnmaskWith(translated string, originals []string, form MarkerForm) (string, bool) {
	if int(form) >= len(markerForms) || len(originals) > 4096 {
		return "", false
	}
	return restore(translated, originals, markerForms[form])
}

func markerPatterns() []string {
	patterns := make([]string, len(markerForms))
	for i, marker := range markerForms {
		patterns[i] = marker.find.String()
	}
	return patterns
}

type pieceJob struct {
	index int
	text  translatewire.SplitText
}

func mask(text translatewire.SplitText, marker markerForm) string {
	var out strings.Builder
	for i, piece := range text.Pieces {
		if i > 0 {
			out.WriteString(marker.open)
			out.WriteString(strconv.Itoa(i - 1))
			out.WriteString(marker.close)
		}
		out.WriteString(piece)
	}
	return out.String()
}

func restore(raw string, originals []string, marker markerForm) (string, bool) {
	var out strings.Builder
	seen := make([]bool, len(originals))
	start := 0
	for _, match := range marker.find.FindAllStringSubmatchIndex(raw, -1) {
		index, err := strconv.Atoi(raw[match[2]:match[3]])
		if err != nil || index >= len(seen) || seen[index] {
			return "", false
		}
		seen[index] = true
		out.WriteString(raw[start:match[0]])
		out.WriteString(originals[index])
		start = match[1]
	}
	if slices.Contains(seen, false) {
		return "", false
	}
	out.WriteString(raw[start:])
	return out.String(), true
}

func (p *Provider) translatePieces(ctx context.Context, jobs []pieceJob, target string, output []string) error {
	var input []string
	for _, job := range jobs {
		for _, piece := range job.text.Pieces {
			if IsTranslatable(piece) {
				input = append(input, strings.TrimSpace(piece))
			}
		}
	}
	translations, err := p.send(ctx, input, target)
	if err != nil {
		return err
	}
	position := 0
	for _, job := range jobs {
		pieces := make([]string, len(job.text.Pieces))
		for i, piece := range job.text.Pieces {
			if IsTranslatable(piece) {
				pieces[i] = translations[position]
				position++
			}
		}
		output[job.index], err = AssemblePieces(job.text, pieces)
		if err != nil {
			return err
		}
	}
	return nil
}

// AssemblePieces joins independently translated pieces and preserves spacing
// and protected text from the source.
func AssemblePieces(source ProtectedText, translations []string) (string, error) {
	if len(source.Pieces) != len(source.Originals)+1 || len(source.Pieces) != len(translations) {
		return "", errProtectedText
	}
	var result strings.Builder
	for i, piece := range source.Pieces {
		if i > 0 {
			result.WriteString(source.Originals[i-1])
		}
		if !IsTranslatable(piece) {
			result.WriteString(piece)
			continue
		}
		lead := len(piece) - len(strings.TrimLeftFunc(piece, unicode.IsSpace))
		trail := len(strings.TrimRightFunc(piece, unicode.IsSpace))
		result.WriteString(piece[:lead])
		result.WriteString(strings.TrimSpace(translations[i]))
		result.WriteString(piece[trail:])
	}
	return result.String(), nil
}

// IsTranslatable reports whether a piece has letters or numbers.
func IsTranslatable(text string) bool {
	return strings.ContainsFunc(text, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsNumber(r) })
}

var alias = map[string]string{"nb": "no", "iw": "he", "in": "id", "tl": "fil"}

// LanguageToken maps a locale to the model's target code and retains exact
// codes declared by the sidecar.
func LanguageToken(raw string, known []string) string {
	code := strings.TrimSpace(raw)
	if slices.Contains(known, code) {
		return code
	}
	code = strings.ReplaceAll(strings.ToLower(code), "_", "-")
	base, tail, _ := strings.Cut(code, "-")
	if base == "zh" {
		for part := range strings.SplitSeq(tail, "-") {
			if part == "hant" || part == "tw" || part == "hk" || part == "mo" {
				return "zh_Hant"
			}
		}
	}
	if alternate := alias[base]; alternate != "" {
		return alternate
	}
	return base
}

// LanguageName returns an English language label when available.
func LanguageName(code string) string {
	normalized := strings.ReplaceAll(code, "_", "-")
	if name := translatewire.LanguageName(normalized); name != normalized {
		return name
	}
	return code
}
