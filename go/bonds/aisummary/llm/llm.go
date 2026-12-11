// Package llm summarizes text through Molecule's swappable chat bond.
package llm

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type Config struct {
	Registry *bond.Registry
	Chat     ai.Provider
	Provider string
	Model    string
}

type Provider struct {
	source aicompose.Source
	model  string
}

var _ aisummary.Provider = (*Provider)(nil)

func New(cfg Config) *Provider {
	return &Provider{aicompose.Source{Registry: cfg.Registry, Chat: cfg.Chat, Provider: cfg.Provider}, cfg.Model}
}

func (*Provider) Name() string { return "llm" }

func (p *Provider) Summarize(ctx context.Context, input aisummary.Input) (aisummary.Result, error) {
	if input.Text == "" || len(input.Text) > 1<<20 || !utf8.ValidString(input.Text) || len(input.Focus) > 16<<10 ||
		input.MaxWords < 0 || input.MaxWords > 10_000 || input.MaxLength < 0 || input.MaxLength > 100_000 ||
		input.Sentences < 0 || input.Sentences > 200 || input.Attempts < 0 || input.Attempts > 10 {
		return aisummary.Result{}, aisummary.ErrInput
	}
	format := "a concise paragraph"
	switch input.Format {
	case "", aisummary.Paragraph:
	case aisummary.Bullets:
		format = "a concise bulleted list"
	case aisummary.TLDR:
		format = "a single-sentence TL;DR"
		if input.Sentences == 0 {
			input.Sentences = 1
		}
	default:
		return aisummary.Result{}, aisummary.ErrInput
	}
	provider, err := p.source.Resolve(input.Provider)
	if err != nil {
		return aisummary.Result{}, err
	}
	if input.Model == "" {
		input.Model = p.model
	}
	if input.MaxWords > 0 || input.Sentences > 0 {
		return capped(ctx, provider, input)
	}
	instructions := "You are an expert summarizer. Produce " + format + " summary of the user's text.\n"
	if input.MaxLength > 0 {
		instructions += fmt.Sprintf("Keep it to roughly %d words max.\n", input.MaxLength)
	}
	if input.Focus != "" {
		instructions += "Focus on: " + input.Focus + "\n"
	}
	instructions += "Return only the summary, with no preamble, labels, or commentary."
	text, usage, err := aicompose.Complete(ctx, provider, ai.Chat{Model: input.Model, System: instructions,
		Messages: []ai.Message{aicompose.Message(ai.User, input.Text)}})
	return aisummary.Result{Summary: strings.TrimFunc(text, validation.JavaScriptWhitespace), Usage: usage}, err
}

func capped(ctx context.Context, provider ai.Provider, input aisummary.Input) (aisummary.Result, error) {
	sentences := max(1, input.Sentences)
	shape := "one sentence"
	if sentences > 1 {
		shape = fmt.Sprintf("at most %d sentences", sentences)
	}
	constraints := shape
	initialShape := shape
	if limit := input.MaxWords; limit > 0 {
		initialShape += fmt.Sprintf(" of about %d words (never more than %d)", max(5, int(math.Round(float64(limit)*0.7))), limit)
		constraints += fmt.Sprintf(" of at most %d words", limit)
	}
	instructions := "Summarize the user's text in " + initialShape + ", stating what the text does or says.\n"
	if input.Focus != "" {
		instructions += "Focus on: " + input.Focus + "\n"
	}
	instructions += "Reply with the summary only: no preamble, no label, no quotes, no markdown."
	messages := []ai.Message{aicompose.Message(ai.User, input.Text)}
	attempts := input.Attempts
	if attempts == 0 {
		attempts = 3
	}
	var candidates []string
	var usage *ai.Usage
	for attempt := 1; attempt <= attempts; attempt++ {
		text, metered, err := aicompose.Complete(ctx, provider, ai.Chat{Model: input.Model, System: instructions, Messages: messages, MaxTokens: max(2048, input.MaxWords*16)})
		if err != nil {
			return aisummary.Result{}, err
		}
		usage = addUsage(usage, metered)
		cleaned := CleanSummary(text)
		kept := FirstSentences(cleaned, sentences)
		if MeetsCap(kept, input.MaxWords) {
			return outcome(kept, true, attempt, usage), nil
		}
		if kept != "" {
			candidates = append(candidates, kept)
		}
		if cleaned == "" {
			cleaned = "(no answer)"
		}
		followup := "Reply with the summary only, as " + constraints + "."
		if kept != "" {
			followup = fmt.Sprintf("That is %d words. Rewrite it as %s, ending with a full stop. Reply with the summary only.", CountWords(kept), constraints)
		}
		messages = append(messages, aicompose.Message(ai.Assistant, cleaned),
			aicompose.Message(ai.User, followup))
	}
	shortest := ""
	for _, candidate := range candidates {
		if one := FirstSentences(candidate, 1); MeetsCap(one, input.MaxWords) {
			return outcome(one, true, attempts, usage), nil
		}
		if shortest == "" || CountWords(candidate) < CountWords(shortest) {
			shortest = candidate
		}
	}
	if shortest == "" {
		return aisummary.Result{}, aicompose.ErrResponse
	}
	return outcome(shortest, false, attempts, usage), nil
}

func outcome(summary string, within bool, attempts int, usage *ai.Usage) aisummary.Result {
	return aisummary.Result{Summary: summary, WithinCap: &within, Usage: usage, Attempts: attempts}
}

func addUsage(total, next *ai.Usage) *ai.Usage {
	if next == nil {
		return total
	}
	if total == nil {
		return next
	}
	total.InputTokens += next.InputTokens
	total.OutputTokens += next.OutputTokens
	return total
}

var (
	thinking     = regexp.MustCompile(`(?is)<think(?:ing)?>.*?</think(?:ing)?>`)
	label        = regexp.MustCompile(`(?i)^(?:\*\*)?(?:tl;?\s?dr|summary)(?:\*\*)?\s*[:\-–—]\s*`)
	opening      = regexp.MustCompile(`^(?:\*\*|__|["“'‘])+`)
	closing      = regexp.MustCompile(`(?:\*\*|__|["”'’])+$`)
	markdownLink = regexp.MustCompile(`\[([^\]]+)\]\([^)]*\)`)
	boldStars    = regexp.MustCompile(`\*\*([^*]+)\*\*`)
	boldUnder    = regexp.MustCompile(`__([^_]+)__`)
	emphasis     = regexp.MustCompile(`(^|[\s(])[*_]([^*_\s][^*_]*?)[*_]([\s).,;:!?]|$)`)
)

func summaryWords(value string) []string {
	return strings.FieldsFunc(value, validation.JavaScriptWhitespace)
}

func CountWords(value string) int { return len(summaryWords(value)) }

func CleanSummary(raw string) string {
	value := strings.Join(summaryWords(thinking.ReplaceAllString(raw, "")), " ")
	value = label.ReplaceAllString(value, "")
	value = closing.ReplaceAllString(opening.ReplaceAllString(value, ""), "")
	value = boldStars.ReplaceAllString(value, "$1")
	value = boldUnder.ReplaceAllString(value, "$1")
	for next := emphasis.ReplaceAllString(value, "$1$2$3"); next != value; next = emphasis.ReplaceAllString(value, "$1$2$3") {
		value = next
	}
	value = markdownLink.ReplaceAllString(value, "$1")
	return strings.TrimFunc(strings.ReplaceAll(value, "`", ""), validation.JavaScriptWhitespace)
}

const trailing = `"')]”’`

func completeSentence(value string) bool {
	value = strings.TrimRight(value, trailing)
	return len(value) > 0 && strings.ContainsRune(".!?", rune(value[len(value)-1]))
}

func FirstSentences(value string, count int) string {
	if count <= 0 {
		return ""
	}
	var sentences []string
	start, separator := 0, -1
	for position, char := range value {
		if validation.JavaScriptWhitespace(char) {
			if separator == -1 {
				separator = position
			}
			continue
		}
		if separator >= start && completeSentence(value[start:separator]) && sentenceStart(value[position:]) {
			sentences = append(sentences, value[start:separator])
			if len(sentences) == count {
				return strings.Join(sentences, " ")
			}
			start = position
		}
		separator = -1
	}
	if remaining := value[start:]; completeSentence(remaining) {
		sentences = append(sentences, remaining)
	}
	return strings.Join(sentences, " ")
}

func sentenceStart(value string) bool {
	char, size := utf8.DecodeRuneInString(value)
	if strings.ContainsRune(`"'(“‘`, char) {
		char, _ = utf8.DecodeRuneInString(value[size:])
	}
	return char >= 'A' && char <= 'Z' || char >= '0' && char <= '9'
}

var functionWords = strings.Fields("a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then")

func MeetsCap(value string, maxWords int) bool {
	words := summaryWords(value)
	if len(words) == 0 || maxWords > 0 && len(words) > maxWords || !completeSentence(value) {
		return false
	}
	last := strings.ToLower(strings.TrimRight(words[len(words)-1], ".!?"+trailing))
	if last == "" {
		return false
	}
	for _, bad := range functionWords {
		if last == bad {
			return false
		}
	}
	return true
}
