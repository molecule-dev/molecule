// Package agenttranscript defines normalized, read-only coding-assistant transcripts.
package agenttranscript

import "errors"

const Category = "agent-transcript"

var ErrUnrecognized = errors.New("agent transcript: input format is unrecognized")

type Role string

const (
	User      Role = "user"
	Assistant Role = "assistant"
)

type WriteKind string

const (
	Create WriteKind = "create"
	Edit   WriteKind = "edit"
)

type FileWrite struct {
	Path     string    `json:"path"`
	Kind     WriteKind `json:"kind"`
	Text     string    `json:"text"`
	Complete bool      `json:"complete"`
}

type Turn struct {
	Role      Role        `json:"role"`
	Text      string      `json:"text"`
	Timestamp string      `json:"timestamp,omitempty"`
	Model     string      `json:"model,omitempty"`
	Files     []FileWrite `json:"files"`
}

type Session struct {
	Format         string `json:"format"`
	Harness        string `json:"harness"`
	HarnessVersion string `json:"harnessVersion,omitempty"`
	Model          string `json:"model,omitempty"`
	StartedAt      string `json:"startedAt,omitempty"`
	Turns          []Turn `json:"turns"`
}

type Input struct {
	Text     string
	FileName string
}

type Reader interface {
	Format() string
	Label() string
	Detect(Input) bool
	Read(Input) (Session, error)
}
