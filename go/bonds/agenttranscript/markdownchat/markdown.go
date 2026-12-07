// Package markdownchat reads plain-text and Markdown speaker-labeled chats.
package markdownchat

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "markdown-chat" }
func (Reader) Label() string  { return "Markdown chat" }

const names = `(user|human|you|me|assistant|ai|bot|model|agent|claude|chatgpt|gpt|gemini|copilot|cursor)`

var markers = []*regexp.Regexp{
	regexp.MustCompile(`(?i)^#{1,4}\s+` + names + `\s*:?\s*$`),
	regexp.MustCompile(`(?i)^\*\*` + names + `(?::\*\*|\*\*:?)\s*(.*)$`),
	regexp.MustCompile(`(?i)^` + names + `:\s*(.*)$`),
}

var fencePattern = regexp.MustCompile(`^\s*(\x60{3,}|~{3,})`)
var trailingRule = regexp.MustCompile(`\n+-{3,}\s*$`)
var normalizeNewlines = strings.NewReplacer("\r\n", "\n", "\r", "\n")

func marker(line string, style int) (agenttranscript.Role, string) {
	match := markers[style].FindStringSubmatch(line)
	if len(match) < 2 {
		return "", ""
	}
	role := agenttranscript.Assistant
	switch strings.ToLower(match[1]) {
	case "user", "human", "you", "me":
		role = agenttranscript.User
	}
	var body string
	if len(match) > 2 {
		body = strings.TrimSpace(match[2])
	}
	return role, body
}

type line struct {
	text   string
	fenced bool
}

func linesOf(content string) []line {
	text := strings.Split(normalizeNewlines.Replace(content), "\n")
	result := make([]line, 0, len(text))
	var fence byte
	for _, value := range text {
		wasFenced := fence != 0
		seen := fencePattern.FindStringSubmatch(value)
		if len(seen) == 2 {
			if fence == 0 {
				fence = seen[1][0]
			} else if fence == seen[1][0] {
				fence = 0
			}
		}
		result = append(result, line{value, wasFenced || len(seen) > 0})
	}
	return result
}

func chatStyle(lines []line) int {
	style := -1
	seen := map[agenttranscript.Role]bool{}
	for _, line := range lines {
		if line.fenced {
			continue
		}
		if style < 0 {
			for i := range markers {
				if role, _ := marker(line.text, i); role != "" {
					style = i
					break
				}
			}
		}
		if style >= 0 {
			role, _ := marker(line.text, style)
			if role != "" {
				seen[role] = true
			}
			if seen[agenttranscript.User] && seen[agenttranscript.Assistant] {
				return style
			}
		}
	}
	return -1
}

func (Reader) Detect(input agenttranscript.Input) bool { return chatStyle(linesOf(input.Text)) >= 0 }

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	lines := linesOf(input.Text)
	style := chatStyle(lines)
	if style < 0 {
		return agenttranscript.Session{}, fmt.Errorf("%w: expected Markdown user and assistant speaker markers", agenttranscript.ErrUnrecognized)
	}
	turns := []agenttranscript.Turn{}
	var current agenttranscript.Role
	var body []string
	flush := func() {
		if current == "" {
			return
		}
		text := strings.TrimSpace(strings.Join(body, "\n"))
		if text != "" {
			last := len(turns) - 1
			if last >= 0 && turns[last].Role == current {
				turns[last].Text += "\n\n" + text
			} else {
				turns = append(turns, agenttranscript.Turn{Role: current, Text: text, Files: []agenttranscript.FileWrite{}})
			}
		}
		body = nil
	}
	for _, line := range lines {
		if !line.fenced {
			if role, rest := marker(line.text, style); role != "" {
				flush()
				current = role
				if rest != "" {
					body = append(body, rest)
				}
				continue
			}
		}
		if current != "" {
			body = append(body, line.text)
		}
	}
	flush()
	for i := range turns {
		turns[i].Text = strings.TrimSpace(trailingRule.ReplaceAllString(turns[i].Text, ""))
	}
	return agenttranscript.Session{Format: r.Format(), Harness: r.Label(), Turns: turns}, nil
}
