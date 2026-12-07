package copilotchat

import (
	"encoding/json"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type uri struct {
	Path   string  `json:"path"`
	FSPath *string `json:"fsPath"`
	URI    *uri    `json:"uri"`
}

func pathOf(descriptor *uri) string {
	for descriptor != nil && descriptor.URI != nil {
		descriptor = descriptor.URI
	}
	if descriptor == nil {
		return ""
	}
	if descriptor.FSPath != nil {
		return *descriptor.FSPath
	}
	return descriptor.Path
}

type part struct {
	Kind      json.RawMessage   `json:"kind"`
	Value     string            `json:"value"`
	Name      *string           `json:"name"`
	Reference *uri              `json:"inlineReference"`
	URI       *uri              `json:"uri"`
	Edits     []json.RawMessage `json:"edits"`
}

func insertedLines(edits []json.RawMessage) []string {
	var inserted []string
	for _, raw := range edits {
		var group []json.RawMessage
		if json.Unmarshal(raw, &group) != nil {
			continue
		}
		for _, data := range group {
			var replacement struct {
				Text string `json:"text"`
			}
			if json.Unmarshal(data, &replacement) == nil && replacement.Text != "" {
				inserted = append(inserted, replacement.Text)
			}
		}
	}
	return inserted
}

func readResponse(parts []json.RawMessage) (string, []agenttranscript.FileWrite) {
	var prose strings.Builder
	files := []agenttranscript.FileWrite{}
	for _, raw := range parts {
		var part part
		if json.Unmarshal(raw, &part) != nil {
			continue
		}
		if len(part.Kind) == 0 {
			prose.WriteString(part.Value)
			continue
		}
		var kind string
		if json.Unmarshal(part.Kind, &kind) != nil {
			continue
		}
		switch kind {
		case "inlineReference":
			label := pathOf(part.Reference)
			if separator := strings.LastIndexByte(label, '/'); separator >= 0 {
				label = label[separator+1:]
			}
			if part.Name != nil {
				label = *part.Name
			}
			if label != "" {
				prose.WriteString("`" + label + "`")
			}
		case "textEditGroup":
			path := pathOf(part.URI)
			lines := insertedLines(part.Edits)
			if path != "" && len(lines) > 0 {
				files = append(files, agenttranscript.FileWrite{
					Path: path, Kind: agenttranscript.Edit, Text: strings.Join(lines, "\n"), Complete: true,
				})
			}
		}
	}
	return strings.TrimSpace(prose.String()), files
}
