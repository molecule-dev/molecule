// Package cursor reads saved Cursor Markdown chat exports.
package cursor

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "cursor" }
func (Reader) Label() string  { return "Cursor" }

var newlines = strings.NewReplacer("\r\n", "\n", "\r", "\n")
var exported = regexp.MustCompile(`^_Exported on .+ from Cursor(?: \(([^)]+)\))?_\s*$`)
var speaker = regexp.MustCompile(`^\*\*(User|Cursor)\*\*\s*$`)

func header(lines []string) ([]string, bool) {
	nonempty := slices.DeleteFunc(slices.Clone(lines), func(line string) bool { return strings.TrimSpace(line) == "" })
	if len(nonempty) < 3 || !strings.HasPrefix(nonempty[0], "# ") {
		return nil, false
	}
	match := exported.FindStringSubmatch(nonempty[1])
	return match, len(match) > 0 && slices.ContainsFunc(nonempty[2:], speaker.MatchString)
}

func (Reader) Detect(input agenttranscript.Input) bool {
	_, ok := header(strings.Split(newlines.Replace(input.Text), "\n"))
	return ok
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	lines := strings.Split(newlines.Replace(input.Text), "\n")
	match, ok := header(lines)
	if !ok {
		return agenttranscript.Session{}, fmt.Errorf("%w: expected a Cursor Markdown export header", agenttranscript.ErrUnrecognized)
	}
	result := agenttranscript.Session{Format: r.Format(), Harness: r.Label(), HarnessVersion: match[1], Turns: []agenttranscript.Turn{}}
	var current agenttranscript.Role
	var body []string
	flush := func() {
		for len(body) > 0 && strings.TrimSpace(body[len(body)-1]) == "" {
			body = body[:len(body)-1]
		}
		if len(body) > 0 && strings.TrimSpace(body[len(body)-1]) == "---" {
			body = body[:len(body)-1]
		}
		if text := strings.TrimSpace(strings.Join(body, "\n")); text != "" {
			last := len(result.Turns) - 1
			if last >= 0 && result.Turns[last].Role == current {
				result.Turns[last].Text += "\n\n" + text
			} else {
				result.Turns = append(result.Turns, agenttranscript.Turn{Role: current, Text: text, Files: []agenttranscript.FileWrite{}})
			}
		}
		body = nil
	}
	for _, line := range lines {
		marker := speaker.FindStringSubmatch(line)
		if len(marker) > 0 {
			flush()
			current = agenttranscript.Assistant
			if marker[1] == "User" {
				current = agenttranscript.User
			}
		} else if current != "" {
			body = append(body, line)
		}
	}
	flush()
	return result, nil
}
