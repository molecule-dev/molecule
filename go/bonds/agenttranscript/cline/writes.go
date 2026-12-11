package cline

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/internal/patch"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

var (
	newlines          = strings.NewReplacer("\r\n", "\n", "\r", "\n")
	searchMarker      = regexp.MustCompile(`^(?:-{7,}|<{7}) SEARCH$`)
	replacementMarker = regexp.MustCompile(`^(?:\+{7,}|>{7}) REPLACE$`)
	lineNumber        = regexp.MustCompile(`^:start_line:\d+$`)
)

type replacement struct {
	Text string
	Kind agenttranscript.WriteKind
}

func replacementsOf(text string) []replacement {
	text = newlines.Replace(text)
	lines := strings.Split(text, "\n")
	var out []replacement
	if !slices.ContainsFunc(lines, func(line string) bool { return searchMarker.MatchString(strings.TrimSpace(line)) }) {
		if slices.ContainsFunc(lines, func(line string) bool { return strings.HasPrefix(line, "*** Begin Patch") }) {
			for _, file := range patch.FileWrites(text, patch.OpenCode) {
				out = append(out, replacement{Text: file.Text, Kind: file.Kind})
			}
		}
		return out
	}
	const (
		idle = iota
		readingSearch
		readingReplacement
	)
	state := idle
	var before, after []string
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		switch {
		case searchMarker.MatchString(line):
			state, before, after = readingSearch, nil, nil
		case state == readingSearch && line == "=======":
			state = readingReplacement
		case state == readingReplacement && replacementMarker.MatchString(line):
			kind := agenttranscript.Edit
			if strings.TrimSpace(strings.Join(before, "")) == "" {
				kind = agenttranscript.Create
			}
			out = append(out, replacement{Text: strings.Join(after, "\n"), Kind: kind})
			state = idle
		case state == readingSearch && line != "-------" && !lineNumber.MatchString(line):
			before = append(before, raw)
		case state == readingReplacement:
			after = append(after, raw)
		}
	}
	return out
}

func writesOf(text string) []agenttranscript.FileWrite {
	var message struct {
		Tool    string  `json:"tool"`
		Path    string  `json:"path"`
		Content *string `json:"content"`
		Diff    string  `json:"diff"`
	}
	if json.Unmarshal([]byte(text), &message) != nil || message.Path == "" {
		return nil
	}
	switch message.Tool {
	case "newFileCreated", "editedExistingFile", "appliedDiff":
	default:
		return nil
	}
	if message.Tool != "newFileCreated" || message.Content == nil {
		var writes []agenttranscript.FileWrite
		for _, rep := range replacementsOf(message.Diff) {
			writes = append(writes, agenttranscript.FileWrite{Path: message.Path, Kind: rep.Kind, Text: rep.Text, Complete: true})
		}
		if len(writes) > 0 {
			return writes
		}
	}
	if message.Content != nil {
		return []agenttranscript.FileWrite{{Path: message.Path, Kind: agenttranscript.Create, Text: *message.Content, Complete: true}}
	}
	return []agenttranscript.FileWrite{{Path: message.Path, Kind: agenttranscript.Edit}}
}
