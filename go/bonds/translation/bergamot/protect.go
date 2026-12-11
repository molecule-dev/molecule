package bergamot

import (
	"context"
	"html"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/translation"
)

var (
	protectedToken = regexp.MustCompile(`⟦\s*([0-9]+)\s*⟧`)
	protectedTag   = regexp.MustCompile(`([^\S\n]*)<x id="([0-9]+)"></x>([^\S\n]*)`)
	htmlEscaper    = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
)

type span struct {
	start, end    int
	before, after bool
}

type protectedText struct {
	text  string
	spans []span
}

func makePattern(values []string) (*regexp.Regexp, error) {
	literals := slices.Clone(values)
	slices.SortStableFunc(literals, func(a, b string) int { return len(b) - len(a) })
	unique := make(map[string]bool, len(literals))
	parts := make([]string, 0, len(literals))
	for _, value := range literals {
		if value == "" || unique[value] {
			continue
		}
		unique[value] = true
		parts = append(parts, regexp.QuoteMeta(value))
	}
	if len(parts) == 0 {
		return nil, nil
	}
	result, err := regexp.Compile(strings.Join(parts, "|"))
	if err != nil {
		return nil, ErrInput
	}
	return result, nil
}

func firstRune(value string) rune {
	if value == "" {
		return 0
	}
	r, _ := utf8.DecodeRuneInString(value)
	return r
}

func lastRune(value string) rune {
	if value == "" {
		return 0
	}
	r, _ := utf8.DecodeLastRuneInString(value)
	return r
}

func findSpans(raw string, pattern *regexp.Regexp) protectedText {
	entry := protectedText{text: raw}
	if pattern != nil {
		for _, location := range pattern.FindAllStringIndex(raw, -1) {
			start, end := location[0], location[1]
			entry.spans = append(entry.spans, span{start: start, end: end,
				before: unicode.IsSpace(lastRune(raw[:start])), after: unicode.IsSpace(firstRune(raw[end:]))})
		}
	}
	return entry
}

func (p protectedText) mask(markup, callerMarkup bool) string {
	var output strings.Builder
	last := 0
	write := func(value string) {
		if markup && !callerMarkup {
			value = htmlEscaper.Replace(value)
		}
		output.WriteString(value)
	}
	for i, item := range p.spans {
		write(p.text[last:item.start])
		number := strconv.Itoa(i)
		if markup {
			output.WriteString(`<x id="` + number + `"></x>`)
		} else {
			output.WriteString("⟦" + number + "⟧")
		}
		last = item.end
	}
	write(p.text[last:])
	return output.String()
}

func markUsed(matches [][]int, text string, count, group int) ([]int, bool) {
	if len(matches) != count {
		return nil, false
	}
	seen := make([]bool, count)
	order := make([]int, 0, count)
	for _, match := range matches {
		i, err := strconv.Atoi(text[match[group]:match[group+1]])
		if err != nil || i < 0 || i >= count || seen[i] {
			return nil, false
		}
		seen[i] = true
		order = append(order, i)
	}
	return order, true
}

func (p protectedText) restoreTokens(text string) (string, bool) {
	matches := protectedToken.FindAllStringSubmatchIndex(text, -1)
	order, okay := markUsed(matches, text, len(p.spans), 2)
	if !okay {
		return "", false
	}
	var output strings.Builder
	last := 0
	for i, match := range matches {
		item := p.spans[order[i]]
		output.WriteString(text[last:match[0]])
		output.WriteString(p.text[item.start:item.end])
		last = match[1]
	}
	output.WriteString(text[last:])
	return output.String(), true
}

func noSpace(r rune) bool {
	return r == 0 || unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Thai, unicode.Lao, unicode.Khmer, unicode.Myanmar) ||
		r >= 0x3000 && r <= 0x303f || r >= 0xff00 && r <= 0xffef
}

func (p protectedText) restoreHTML(text string, callerMarkup bool) (string, error) {
	matches := protectedTag.FindAllStringSubmatchIndex(text, -1)
	order, okay := markUsed(matches, text, len(p.spans), 4)
	if !okay {
		return "", translation.ErrPlaceholder
	}
	var output strings.Builder
	last := 0
	decode := func(value string) string {
		if !callerMarkup {
			return html.UnescapeString(value)
		}
		return value
	}
	for i, match := range matches {
		item := p.spans[order[i]]
		before := decode(text[last:match[0]])
		prev, next := lastRune(decode(text[:match[0]])), firstRune(decode(text[match[1]:]))
		output.WriteString(before)
		if !noSpace(prev) && (match[2] != match[3] || item.before) {
			output.WriteByte(' ')
		}
		output.WriteString(p.text[item.start:item.end])
		if !noSpace(next) && (match[6] != match[7] || item.after && (unicode.IsLetter(next) || unicode.IsNumber(next))) {
			output.WriteByte(' ')
		}
		last = match[1]
	}
	output.WriteString(decode(text[last:]))
	restored := output.String()
	if !unicode.IsSpace(firstRune(p.text)) {
		restored = strings.TrimLeftFunc(restored, unicode.IsSpace)
	}
	if !unicode.IsSpace(lastRune(p.text)) {
		restored = strings.TrimRightFunc(restored, unicode.IsSpace)
	}
	return restored, nil
}

func (p *Provider) translateProtected(ctx context.Context, models []Model, req translation.Request) ([]string, error) {
	pattern, err := makePattern(req.Protect)
	if err != nil {
		return nil, err
	}
	markup := req.TagHandling != ""
	if markup && req.TagHandling != "html" && req.TagHandling != "xml" {
		return nil, ErrInput
	}
	sources := make([]protectedText, 0, len(req.Texts))
	plain := make([]string, 0, len(req.Texts))
	for _, raw := range req.Texts {
		source := findSpans(raw, pattern)
		sources = append(sources, source)
		if !markup {
			plain = append(plain, source.mask(false, false))
		}
	}
	result := make([]string, len(sources))
	retry := make([]int, 0, len(sources))
	if markup {
		for i := range sources {
			retry = append(retry, i)
		}
	} else {
		first, err := p.translate(ctx, Batch{Models: models, Texts: plain})
		if err != nil {
			return nil, err
		}
		for i, text := range first {
			if value, okay := sources[i].restoreTokens(text); okay {
				result[i] = value
			} else {
				retry = append(retry, i)
			}
		}
	}
	if len(retry) == 0 {
		return result, nil
	}
	input := make([]string, 0, len(retry))
	for _, index := range retry {
		input = append(input, sources[index].mask(true, markup))
	}
	second, err := p.translate(ctx, Batch{Models: models, Texts: input, HTML: true})
	if err != nil {
		return nil, err
	}
	for i, index := range retry {
		result[index], err = sources[index].restoreHTML(second[i], markup)
		if err != nil {
			return nil, err
		}
	}
	return result, nil
}
