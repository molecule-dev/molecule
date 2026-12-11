package codex

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/internal/patch"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

var patchBlock = regexp.MustCompile(`(?s)\*\*\* Begin Patch.*?\*\*\* End Patch`)
var quotedPatch = regexp.MustCompile(`"(?:[^"\\]|\\.)*?\*\*\* Begin Patch(?:[^"\\]|\\.)*?"`)

func findPatches(input string) []string {
	var patches []string
	for _, match := range quotedPatch.FindAllString(input, -1) {
		var decoded string
		if json.Unmarshal([]byte(match), &decoded) == nil {
			patches = append(patches, patchBlock.FindAllString(decoded, -1)...)
		}
	}
	if len(patches) == 0 {
		return patchBlock.FindAllString(input, -1)
	}
	return patches
}

type writeCollector struct {
	writes []agenttranscript.FileWrite
	kind   agenttranscript.WriteKind
	path   string
	lines  []string
}

func (w *writeCollector) close() {
	if w.kind != "" {
		for len(w.lines) > 0 && strings.TrimSpace(w.lines[len(w.lines)-1]) == "" {
			w.lines = w.lines[:len(w.lines)-1]
		}
		w.writes = append(w.writes, agenttranscript.FileWrite{
			Path: w.path, Kind: w.kind, Text: strings.Join(w.lines, "\n"), Complete: true,
		})
	}
	w.kind, w.path, w.lines = "", "", nil
}

func writesOfPatch(text string) []agenttranscript.FileWrite {
	return patch.FileWrites(text, patch.Codex)
}

var activityUpdate = regexp.MustCompile(`^Update(?: \{[^}]*\})?: (.+)$`)
var activityBoundary = regexp.MustCompile(`^(?:Delete(?: \{[^}]*\})?: |file changes: )`)

func writesOfActivity(body []string) []agenttranscript.FileWrite {
	var collector writeCollector
	for _, raw := range body {
		line := strings.TrimPrefix(raw, "    ")
		match := activityUpdate.FindStringSubmatch(line)
		switch {
		case strings.HasPrefix(line, "Add: ") && len(line) > len("Add: "):
			collector.close()
			collector.kind = agenttranscript.Create
			collector.path = strings.TrimSpace(strings.TrimPrefix(line, "Add: "))
		case len(match) > 0:
			collector.close()
			collector.kind = agenttranscript.Edit
			collector.path = strings.TrimSpace(match[1])
		case activityBoundary.MatchString(line):
			collector.close()
		case collector.kind == agenttranscript.Create:
			collector.lines = append(collector.lines, strings.TrimRightFunc(line, unicode.IsSpace))
		case collector.kind == agenttranscript.Edit && strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++"):
			collector.lines = append(collector.lines, strings.TrimRightFunc(line[1:], unicode.IsSpace))
		}
	}
	collector.close()
	return collector.writes
}
