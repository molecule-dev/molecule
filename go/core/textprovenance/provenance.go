// Package textprovenance defines paragraph-level attribution for agent-written text.
package textprovenance

import "github.com/molecule-dev/molecule/go/core/agenttranscript"

const Category = "text-provenance"

type Origin string

const (
	Human Origin = "human"
	AI    Origin = "ai"
)

type Options struct{ MinAIShare *float64 }
type Input struct {
	Paragraphs []string
	Sessions   []agenttranscript.Session
	Options    Options
}

type Source struct {
	Session int `json:"session"`
	Turn    int `json:"turn"`
}

type Paragraph struct {
	Index   int     `json:"index"`
	Origin  Origin  `json:"origin"`
	Words   int     `json:"words"`
	AIWords int     `json:"aiWords"`
	Prompt  string  `json:"prompt,omitempty"`
	Model   string  `json:"model,omitempty"`
	Source  *Source `json:"source,omitempty"`
}

type Attribution struct {
	Paragraphs []Paragraph `json:"paragraphs"`
	Words      int         `json:"words"`
	AIWords    int         `json:"aiWords"`
	AIShare    float64     `json:"aiShare"`
	Prompts    []string    `json:"prompts"`
}

type Provider interface{ Attribute(Input) Attribution }
