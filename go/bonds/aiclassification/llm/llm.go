// Package llm classifies text using the configured chat bond.
package llm

import (
	"context"
	"math"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiclassification"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type Config struct {
	Registry *bond.Registry
	Chat     ai.Provider
	Provider string
}

type Provider struct{ source aicompose.Source }

var _ aiclassification.Provider = (*Provider)(nil)

func New(cfg Config) *Provider {
	return &Provider{aicompose.Source{Registry: cfg.Registry, Chat: cfg.Chat, Provider: cfg.Provider}}
}

func (*Provider) Name() string { return "llm" }

func (p *Provider) Classify(ctx context.Context, input aiclassification.Input) (aiclassification.Result, error) {
	if len(input.Labels) == 0 || len(input.Labels) > 1024 || len(input.Text) > 1<<20 || !utf8.ValidString(input.Text) || len(input.Instructions) > 16<<10 {
		return aiclassification.Result{}, aiclassification.ErrInput
	}
	seen := make(map[string]bool)
	for _, label := range input.Labels {
		if strings.TrimSpace(label) == "" || len(label) > 256 || !utf8.ValidString(label) || seen[label] {
			return aiclassification.Result{}, aiclassification.ErrInput
		}
		seen[label] = true
	}
	provider, err := p.source.Resolve(input.Provider)
	if err != nil {
		return aiclassification.Result{}, err
	}
	mode := "Exactly one label best applies; give the single best label the highest score."
	if input.MultiLabel {
		mode = "Multiple labels may apply; score each label independently."
	}
	instructions := []string{"You are a strict text classifier.", "Classify the text against ONLY the provided candidate labels — never invent new labels.", mode}
	if input.Instructions != "" {
		instructions = append(instructions, "Additional guidance: "+input.Instructions)
	}
	instructions = append(instructions, `Respond with ONLY a JSON object of the form {"scores": {"<label>": <number between 0 and 1>, ...}} that includes EVERY candidate label. No preamble, no explanation, no code fences.`)
	labels, err := wiretext.JavaScriptJSON(input.Labels)
	if err != nil {
		return aiclassification.Result{}, aiclassification.ErrInput
	}
	user := "Candidate labels: " + string(labels) + "\n\nText to classify:\n" + input.Text
	temperature := 0.0
	text, usage, err := aicompose.Complete(ctx, provider, ai.Chat{Model: input.Model, Temperature: &temperature,
		Messages: []ai.Message{aicompose.Message(ai.System, strings.Join(instructions, "\n")), aicompose.Message(ai.User, user)}})
	if err != nil {
		return aiclassification.Result{}, err
	}
	var response struct{ Scores map[string]any }
	if err := aicompose.Object(text, &response); err != nil || response.Scores == nil {
		return aiclassification.Result{}, aicompose.ErrResponse
	}
	result := aiclassification.Result{Labels: make([]aiclassification.LabelScore, 0, len(input.Labels)), Usage: usage}
	for _, label := range input.Labels {
		result.Labels = append(result.Labels, aiclassification.LabelScore{Label: label, Score: score(response.Scores[label])})
	}
	sort.SliceStable(result.Labels, func(a, b int) bool { return result.Labels[a].Score > result.Labels[b].Score })
	result.Top = result.Labels[0].Label
	return result, nil
}

func score(raw any) float64 {
	var value float64
	switch raw := raw.(type) {
	case float64:
		value = raw
	case string:
		value = validation.QueryNumber(raw)
	case bool:
		if raw {
			value = 1
		}
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0
	}
	return min(1, max(0, value))
}
