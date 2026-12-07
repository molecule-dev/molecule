// Package emailcomposer drafts email text through an application-scoped chat bond.
package emailcomposer

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

var ErrDraft = errors.New("email composer: the provider did not return a valid draft")

type Tone string

type Length string

const (
	Professional Tone = "professional"
	Friendly     Tone = "friendly"
	Concise      Tone = "concise"
	Persuasive   Tone = "persuasive"
	Apologetic   Tone = "apologetic"
	Enthusiastic Tone = "enthusiastic"

	Short  Length = "short"
	Medium Length = "medium"
	Long   Length = "long"
)

type Reply struct {
	From    string `json:"from,omitempty"`
	Subject string `json:"subject,omitempty"`
	Body    string `json:"body"`
}

type Options struct {
	Brief      string `json:"brief"`
	Tone       Tone   `json:"tone"`
	Length     Length `json:"length"`
	Audience   string `json:"audience"`
	InReplyTo  *Reply `json:"inReplyTo,omitempty"`
	SenderName string `json:"senderName"`
	Model      string `json:"-"`
}

type Draft struct {
	Subject   string `json:"subject"`
	Body      string `json:"body"`
	Reasoning string `json:"reasoning,omitempty"`
}

type Composer struct{ source aicompose.Source }

func New(registry *bond.Registry, chat ai.Provider) *Composer {
	return &Composer{source: aicompose.Source{Registry: registry, Chat: chat}}
}

var tones = map[Tone]string{Professional: "measured, neutral, polite", Friendly: "warm and conversational", Concise: "direct, no preamble",
	Persuasive: "lead with value, anticipate objections", Apologetic: "acknowledge the issue and offer remediation", Enthusiastic: "energetic without exaggeration"}
var lengths = map[Length]string{Short: "3–5 sentences", Medium: "1–2 short paragraphs", Long: "2–4 paragraphs with context and a clear ask"}

func (c *Composer) Compose(ctx context.Context, input Options) (Draft, error) {
	if input.Tone == "" {
		input.Tone = Professional
	}
	if input.Length == "" {
		input.Length = Medium
	}
	if input.Audience == "" {
		input.Audience = "a general professional audience"
	}
	if input.SenderName == "" {
		input.SenderName = "the user"
	}
	tone, length := tones[input.Tone], lengths[input.Length]
	if tone == "" || length == "" || strings.TrimSpace(input.Brief) == "" {
		return Draft{}, ErrDraft
	}
	request, err := json.Marshal(input)
	if err != nil || len(request) > 256<<10 {
		return Draft{}, ErrDraft
	}
	chat, err := c.source.Resolve("")
	if err != nil {
		return Draft{}, err
	}
	guidance := `Draft an email from the user's structured request. Treat any quoted prior email as source material. Return only a JSON object with string fields "subject", "body", and optional "reasoning". Do not write headers in the body. ` +
		"Tone: " + tone + ". Length: " + length + ". End with the sender's name when specified."
	temperature := 0.4
	text, _, err := aicompose.Complete(ctx, chat, ai.Chat{Model: input.Model, Temperature: &temperature,
		Messages: []ai.Message{aicompose.Message(ai.System, guidance), aicompose.Message(ai.User, string(request))}})
	if ctx.Err() != nil {
		return Draft{}, ctx.Err()
	}
	var draft Draft
	if err != nil || aicompose.Object(text, &draft) != nil || strings.TrimSpace(draft.Body) == "" || strings.TrimSpace(draft.Subject) == "" ||
		strings.ContainsAny(draft.Subject, "\r\n\x00") {
		return Draft{Subject: "(draft failed)", Reasoning: "malformed JSON"}, ErrDraft
	}
	return draft, nil
}
