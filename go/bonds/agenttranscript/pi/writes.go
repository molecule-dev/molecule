package pi

import (
	"bytes"
	"encoding/json"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type block struct {
	Type string `json:"type"`
	Text string `json:"text"`
	ID   string `json:"id"`
	Name string `json:"name"`
	Args struct {
		Path    string          `json:"path"`
		Content *string         `json:"content"`
		Edits   json.RawMessage `json:"edits"`
		OldText *string         `json:"oldText"`
		NewText *string         `json:"newText"`
	} `json:"arguments"`
}

type edit struct {
	NewText *string `json:"newText"`
}

func parseEdits(raw json.RawMessage) ([]edit, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return nil, true
	}
	if raw[0] == '"' {
		var serialized string
		if json.Unmarshal(raw, &serialized) != nil || !json.Valid([]byte(serialized)) {
			return nil, false
		}
		raw = bytes.TrimSpace([]byte(serialized))
	}
	if raw[0] == '{' {
		var item edit
		if json.Unmarshal(raw, &item) == nil {
			return []edit{item}, true
		}
	}
	var out []edit
	if raw[0] == '[' {
		var entries []json.RawMessage
		if json.Unmarshal(raw, &entries) == nil {
			for _, entry := range entries {
				var item edit
				if json.Unmarshal(entry, &item) == nil {
					out = append(out, item)
				}
			}
		}
	}
	return out, true
}

func (b block) writes() []agenttranscript.FileWrite {
	if b.Args.Path == "" {
		return nil
	}
	switch {
	case b.Name == "write" && b.Args.Content != nil:
		return []agenttranscript.FileWrite{{Path: b.Args.Path, Kind: agenttranscript.Create, Text: *b.Args.Content, Complete: true}}
	case b.Name == "edit":
		edits, ok := parseEdits(b.Args.Edits)
		if !ok {
			return nil
		}
		if b.Args.OldText != nil && b.Args.NewText != nil {
			edits = append(edits, edit{NewText: b.Args.NewText})
		}
		var out []agenttranscript.FileWrite
		for _, item := range edits {
			if item.NewText != nil {
				out = append(out, agenttranscript.FileWrite{Path: b.Args.Path, Kind: agenttranscript.Edit, Text: *item.NewText, Complete: true})
			}
		}
		return out
	default:
		return nil
	}
}
