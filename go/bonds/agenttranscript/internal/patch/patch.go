// Package patch extracts reported file writes from transcript patch text.
package patch

import (
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Dialect uint8

const (
	Codex Dialect = iota
	OpenCode
)

var newlines = strings.NewReplacer("\r\n", "\n", "\r", "\n")

func FileWrites(text string, dialect Dialect) []agenttranscript.FileWrite {
	var writes []agenttranscript.FileWrite
	var file agenttranscript.FileWrite
	var lines []string
	flush := func() {
		if file.Kind != "" {
			file.Text = strings.Join(lines, "\n")
			writes = append(writes, file)
		}
		file, lines = agenttranscript.FileWrite{}, nil
	}
	if dialect == OpenCode {
		text = newlines.Replace(text)
	}
	for line := range strings.SplitSeq(text, "\n") {
		const add = "*** Add File: "
		const update = "*** Update File: "
		switch {
		case strings.HasPrefix(line, add) && len(line) > len(add):
			flush()
			file = agenttranscript.FileWrite{Path: strings.TrimSpace(line[len(add):]), Kind: agenttranscript.Create, Complete: true}
		case strings.HasPrefix(line, update) && len(line) > len(update):
			flush()
			file = agenttranscript.FileWrite{Path: strings.TrimSpace(line[len(update):]), Kind: agenttranscript.Edit, Complete: true}
		case dialect == Codex && strings.HasPrefix(line, "***") && !strings.HasPrefix(line, "*** Move to:"):
			flush()
		case dialect == OpenCode && strings.HasPrefix(line, "*** "):
			flush()
		case file.Kind != "" && strings.HasPrefix(line, "+"):
			lines = append(lines, line[1:])
		}
	}
	flush()
	return writes
}
