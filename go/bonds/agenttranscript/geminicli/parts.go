package geminicli

import (
	"encoding/json"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type call struct {
	Name   string `json:"name"`
	Status string `json:"status"`
	Args   struct {
		Path      string  `json:"file_path"`
		Content   *string `json:"content"`
		NewString *string `json:"new_string"`
	} `json:"args"`
}

func (c call) write() *agenttranscript.FileWrite {
	if c.Args.Path == "" {
		return nil
	}
	switch {
	case c.Name == "write_file" && c.Args.Content != nil:
		return &agenttranscript.FileWrite{Path: c.Args.Path, Kind: agenttranscript.Create, Text: *c.Args.Content, Complete: true}
	case c.Name == "replace" && c.Args.NewString != nil:
		return &agenttranscript.FileWrite{Path: c.Args.Path, Kind: agenttranscript.Edit, Text: *c.Args.NewString, Complete: true}
	default:
		return nil
	}
}

func readPart(raw json.RawMessage) (string, *call) {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text, nil
	}
	var part struct {
		Text    string `json:"text"`
		Thought bool   `json:"thought"`
		Call    *call  `json:"functionCall"`
	}
	if json.Unmarshal(raw, &part) != nil {
		return "", nil
	}
	if part.Thought {
		part.Text = ""
	}
	return part.Text, part.Call
}

func partText(raw json.RawMessage) string {
	var parts []json.RawMessage
	if json.Unmarshal(raw, &parts) != nil {
		text, _ := readPart(raw)
		return text
	}
	var text strings.Builder
	for _, raw := range parts {
		block, _ := readPart(raw)
		text.WriteString(block)
	}
	return text.String()
}
