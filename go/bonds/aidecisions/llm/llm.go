// Package llm answers decision questions with the application's chat provider.
package llm

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/internal/systemone"
)

type Config struct {
	Registry    *bond.Registry
	Chat        ai.Provider
	Provider    string
	Model       string
	Temperature *float64
}

type Provider struct {
	source      aicompose.Source
	model       string
	temperature *float64
}

var _ aidecisions.Provider = (*Provider)(nil)

func New(config Config) *Provider {
	result := &Provider{source: aicompose.Source{Registry: config.Registry, Chat: config.Chat, Provider: config.Provider}, model: config.Model}
	if config.Temperature != nil {
		value := *config.Temperature
		result.temperature = &value
	}
	return result
}

func (*Provider) Name() string { return "llm" }

var jsonFence = regexp.MustCompile("(?i)```(?:json)?\\s*([\\s\\S]*?)```")

// ExtractJSONObject finds the first balanced object in a fenced or plain reply.
func ExtractJSONObject(raw string) (string, bool) {
	if fence := jsonFence.FindStringSubmatch(raw); len(fence) == 2 && fence[1] != "" {
		raw = fence[1]
	}
	start := strings.IndexByte(raw, '{')
	if start < 0 {
		return "", false
	}
	var depth int
	var quoted, escaped bool
	for position := start; position < len(raw); position++ {
		c := raw[position]
		if quoted {
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped = true
			case c == '"':
				quoted = false
			}
			continue
		}
		switch c {
		case '"':
			quoted = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return raw[start : position+1], true
			}
		}
	}
	return "", false
}

func (p *Provider) Decide(ctx context.Context, input aidecisions.Input) (aidecisions.Result, error) {
	if err := input.Validate(); err != nil {
		return aidecisions.Result{}, err
	}
	if len(input.State) > 1<<20 || len(input.Questions) > 256 || len(input.Images) > 8 {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	if p.temperature != nil && (math.IsNaN(*p.temperature) || math.IsInf(*p.temperature, 0)) {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	provider, err := p.source.Resolve("")
	if err != nil {
		return aidecisions.Result{}, err
	}
	user, err := userMessage(input)
	if err != nil {
		return aidecisions.Result{}, err
	}
	model := input.Model
	if model == "" {
		model = p.model
	}
	const instructions = `You answer typed questions about state with calibrated probabilities.
Use only given option keys and level indexes. Probabilities within one question sum to 1.
Respond with one JSON object mapping every question id to its answer object.`
	text, usage, err := aicompose.Complete(ctx, provider, ai.Chat{Model: model, Temperature: p.temperature,
		Messages: []ai.Message{aicompose.Message(ai.System, instructions), user}})
	if err != nil {
		return aidecisions.Result{}, err
	}
	var answers map[string]*struct {
		Probabilities any
		Probability   json.RawMessage
	}
	object, ok := ExtractJSONObject(text)
	if !ok || json.Unmarshal([]byte(object), &answers) != nil {
		return aidecisions.Result{}, aidecisions.ErrResponse
	}
	result := aidecisions.Result{Answers: make(map[string]aidecisions.Answer, len(input.Questions))}
	if usage != nil {
		result.Usage = &aidecisions.Usage{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens}
	}
	for id, question := range input.Questions {
		answer := answers[id]
		if answer == nil {
			return aidecisions.Result{}, aidecisions.ErrResponse
		}
		result.Answers[id], err = systemone.Normalize(question, distribution(question, answer.Probabilities, answer.Probability), input.MinConfidence)
		if err != nil {
			return aidecisions.Result{}, err
		}
	}
	return result, nil
}

func userMessage(input aidecisions.Input) (ai.Message, error) {
	var prompt strings.Builder
	prompt.WriteString("State:\n")
	state := bytes.TrimSpace(input.State)
	if state[0] == '"' {
		var text string
		if json.Unmarshal(state, &text) != nil {
			return ai.Message{}, aidecisions.ErrInput
		}
		prompt.WriteString(text)
	} else {
		var compact bytes.Buffer
		if json.Compact(&compact, state) != nil {
			return ai.Message{}, aidecisions.ErrInput
		}
		prompt.Write(compact.Bytes())
	}
	prompt.WriteString("\n\nQuestions:\n")
	for _, id := range slices.Sorted(maps.Keys(input.Questions)) {
		question := input.Questions[id]
		fmt.Fprintf(&prompt, "- %q: %s\n", id, question.Instructions())
		switch question.Kind() {
		case aidecisions.KindChoice:
			for _, option := range question.Options() {
				fmt.Fprintf(&prompt, "    %q: %s\n", option.Label, option.Description)
			}
			prompt.WriteString(`  Answer format: {"probabilities": {"option_label": 0.0}}. Include every label.` + "\n")
		case aidecisions.KindScore:
			for i, level := range question.Levels() {
				fmt.Fprintf(&prompt, "    %d: %s\n", i, level)
			}
			prompt.WriteString(`  Answer format: {"probabilities": [0.0, 0.0]}. Include an entry for every level.` + "\n")
		case aidecisions.KindYesNo:
			yes, no := question.YesNoCriteria()
			if yes != "" {
				fmt.Fprintf(&prompt, "  Yes means %s\n", yes)
			}
			if no != "" {
				fmt.Fprintf(&prompt, "  No means %s\n", no)
			}
			prompt.WriteString(`  Answer format: {"probability": 0.0}, the probability that the answer is yes.` + "\n")
		}
		if prompt.Len() > 2<<20 {
			return ai.Message{}, aidecisions.ErrInput
		}
	}
	if len(input.Images) == 0 {
		return aicompose.Message(ai.User, prompt.String()), nil
	}
	message := ai.Message{Role: ai.User, Blocks: make([]ai.Block, 0, len(input.Images)+1)}
	var imageBytes int
	for _, image := range input.Images {
		if len(image.Data) > 32<<20-imageBytes || http.DetectContentType(image.Data) != image.MIMEType || !strings.HasPrefix(image.MIMEType, "image/") {
			return ai.Message{}, aidecisions.ErrImages
		}
		imageBytes += len(image.Data)
		message.Blocks = append(message.Blocks, ai.Block{Type: "image", MediaType: image.MIMEType, Data: base64.StdEncoding.EncodeToString(image.Data)})
	}
	message.Blocks = append(message.Blocks, ai.Block{Type: "text", Text: prompt.String()})
	return message, nil
}

func number(raw any) float64 {
	var value float64
	switch raw := raw.(type) {
	case float64:
		value = raw
	case string:
		value, _ = strconv.ParseFloat(strings.TrimSpace(raw), 64)
	case bool:
		if raw {
			value = 1
		}
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0
	}
	return max(0, min(1, value))
}

func distribution(question aidecisions.Question, probabilities any, probability json.RawMessage) *systemone.Distribution {
	result := &systemone.Distribution{}
	if question.Kind() == aidecisions.KindYesNo {
		var parsed any
		if json.Unmarshal(probability, &parsed) == nil {
			value := number(parsed)
			result.Noul = &value
		}
		return result
	}
	result.Probabilities = make(map[string]float64)
	var sum float64
	if question.Kind() == aidecisions.KindChoice {
		provided, _ := probabilities.(map[string]any)
		for _, option := range question.Options() {
			value := number(provided[option.Label])
			result.Probabilities[option.Label] = value
			sum += value
		}
	} else {
		provided, _ := probabilities.([]any)
		for i := range question.Levels() {
			var value float64
			if i < len(provided) {
				value = number(provided[i])
			}
			result.Probabilities[strconv.Itoa(i)] = value
			sum += value
		}
	}
	for label, value := range result.Probabilities {
		if sum == 0 {
			result.Probabilities[label] = 1 / float64(len(result.Probabilities))
		} else {
			result.Probabilities[label] = value / sum
		}
	}
	return result
}
