package madlad

import (
	"context"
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

var markers = []markerForm{
	{"[", "]", regexp.MustCompile(`\[\s*(\d+)\s*\]`)},
	{"<x", "/>", regexp.MustCompile(`<\s*x\s*(\d+)\s*/?\s*>`)},
	{"⟦", "⟧", regexp.MustCompile(`⟦\s*(\d+)\s*⟧`)},
}

func markerPatterns() []string {
	patterns := make([]string, len(markers))
	for i, marker := range markers {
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
			if needsTranslation(piece) {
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
		var result strings.Builder
		for i, piece := range job.text.Pieces {
			if i > 0 {
				result.WriteString(job.text.Originals[i-1])
			}
			if !needsTranslation(piece) {
				result.WriteString(piece)
				continue
			}
			lead := len(piece) - len(strings.TrimLeftFunc(piece, unicode.IsSpace))
			trail := len(strings.TrimRightFunc(piece, unicode.IsSpace))
			result.WriteString(piece[:lead])
			result.WriteString(strings.TrimSpace(translations[position]))
			result.WriteString(piece[trail:])
			position++
		}
		output[job.index] = result.String()
	}
	return nil
}

func needsTranslation(text string) bool {
	return strings.ContainsFunc(text, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsNumber(r) })
}

var alias = map[string]string{"nb": "no", "iw": "he", "in": "id", "tl": "fil"}

func targetLanguage(raw string, known []string) string {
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
