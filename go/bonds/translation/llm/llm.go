// Package llm translates structured batches through a bonded language model.
package llm

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sync/atomic"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

type Config struct {
	Registry     *bond.Registry
	AI           ai.Provider
	ProviderName string
	Model        string
	BatchSize    int
	Temperature  float64
	Instructions string
}

type Provider struct {
	source aicompose.Source
	config Config
	usage  atomic.Int64
}

var _ translation.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.BatchSize == 0 {
		config.BatchSize = 40
	}
	if config.BatchSize < 1 || config.BatchSize > 64 || !(config.Temperature >= 0 && config.Temperature <= 2) || len(config.Instructions) > 16<<10 {
		return nil, errors.New("llm translation: invalid batch size, temperature or instructions")
	}
	source := aicompose.Source{Registry: config.Registry, Chat: config.AI, Provider: config.ProviderName}
	return &Provider{source: source, config: config}, nil
}

func (*Provider) Name() string { return "llm" }

var languageCode = regexp.MustCompile(`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$`)

func (p *Provider) Translate(ctx context.Context, request translation.Request) (translation.Result, error) {
	if err := ctx.Err(); err != nil {
		return translation.Result{}, err
	}
	if len(request.Texts) == 0 {
		return translation.Result{Translations: []translation.Text{}}, nil
	}
	if len(request.Texts) > 256 || !languageCode.MatchString(request.TargetLang) ||
		request.SourceLang != "" && !languageCode.MatchString(request.SourceLang) || len(request.Context) > 16<<10 {
		return translation.Result{}, errors.New("llm translation: invalid language, context, or text count")
	}
	result := translation.Result{Translations: make([]translation.Text, 0, len(request.Texts))}
	request.TagHandling = ""
	masker, err := translatewire.NewMasker(request, "llm")
	if err != nil {
		return translation.Result{}, err
	}
	batches, err := translatewire.Batch(request.Texts, p.config.BatchSize, 16<<10, 0, masker.Mask)
	if err != nil {
		return translation.Result{}, err
	}
	model, err := p.source.Resolve("")
	if err != nil {
		return translation.Result{}, err
	}
	var sent int64
	for _, batch := range batches {
		jobs := make([]job, len(batch))
		output := make([]string, len(batch))
		for i, item := range batch {
			jobs[i] = job{i, item}
			sent += item.Units
		}
		if err := p.translate(ctx, model, request, masker, jobs, output, false); err != nil {
			return translation.Result{}, err
		}
		for _, text := range output {
			result.Translations = append(result.Translations, translation.Text{Text: text, DetectedSourceLang: request.SourceLang})
		}
	}
	p.usage.Add(sent)
	return result, nil
}

type job struct {
	index int
	text  translatewire.Masked
}

func (p *Provider) translate(ctx context.Context, model ai.Provider, request translation.Request, masker translatewire.Masker, jobs []job, output []string, singleRetry bool) error {
	input := make([]string, len(jobs))
	size := 0
	for i, item := range jobs {
		input[i] = item.text.Wire
		size += int(translatewire.UTF16Units(item.text.Wire))
	}
	body, err := wiretext.JavaScriptJSON(struct {
		Strings []string `json:"strings"`
	}{input})
	if err != nil {
		return err
	}
	raw, _, err := aicompose.Complete(ctx, model, ai.Chat{Model: p.config.Model,
		Messages:    []ai.Message{aicompose.Message(ai.System, p.prompt(request)), aicompose.Message(ai.User, string(body))},
		Temperature: &p.config.Temperature, MaxTokens: max(1024, min(size*4, 16_384))})
	if err != nil {
		return err
	}
	var response struct {
		Translations []*string `json:"translations"`
	}
	valid := aicompose.Object(raw, &response) == nil && len(response.Translations) == len(jobs)
	failed := make([]job, 0)
	failure := aicompose.ErrResponse
	for i, item := range jobs {
		if !valid || response.Translations[i] == nil {
			failed = append(failed, item)
			continue
		}
		restored, err := masker.Restore(*response.Translations[i], item.text)
		if err != nil {
			failed = append(failed, item)
			failure = err
			continue
		}
		output[item.index] = restored
	}
	if len(failed) == 0 {
		return nil
	}
	if len(jobs) == 1 {
		if singleRetry {
			return failure
		}
		return p.translate(ctx, model, request, masker, failed, output, true)
	}
	middle := (len(failed) + 1) / 2
	if err := p.translate(ctx, model, request, masker, failed[:middle], output, false); err != nil || middle == len(failed) {
		return err
	}
	return p.translate(ctx, model, request, masker, failed[middle:], output, false)
}

func (p *Provider) prompt(request translation.Request) string {
	from := "the source language (detect it)"
	if request.SourceLang != "" {
		from = translatewire.LanguageName(request.SourceLang)
	}
	prompt := fmt.Sprintf("You are a professional software localizer. Translate every string from %s into %s (language code %q).", from, translatewire.LanguageName(request.TargetLang), request.TargetLang) + `
The input is a JSON object {"strings": [...]}. Answer with ONLY a JSON object {"translations": [...]} holding exactly one translation per input string, in the same order — no commentary, no code fences.
Rules:
- Tokens like ⟦0⟧ are placeholders for values filled in later. Copy each one exactly, once. You may move a token to where the grammar of the target language needs it. Never translate, renumber, drop or add a token.
- Keep literal escape sequences such as \n exactly as written, and keep any leading or trailing spaces.
- These are short user-interface texts: buttons, labels, messages. Use the wording a native app in that language would use, and match the tone and length of the source.
- Keep product names, brand names, code, file names and URLs unchanged.
- If a string is already in the target language, or cannot be translated (a number, a symbol), return it unchanged.`
	if request.Context != "" {
		prompt += "\nContext about these strings: " + request.Context
	}
	if p.config.Instructions != "" {
		prompt += "\n" + p.config.Instructions
	}
	return prompt
}

func (*Provider) Languages(ctx context.Context, _ translation.LanguageType) ([]translation.Language, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return translatewire.ModelLanguages(), nil
}

func (p *Provider) Usage(ctx context.Context) (translation.Usage, error) {
	if err := ctx.Err(); err != nil {
		return translation.Usage{}, err
	}
	return translation.Usage{Count: p.usage.Load()}, nil
}
