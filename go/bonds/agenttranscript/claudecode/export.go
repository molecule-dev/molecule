package claudecode

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

var (
	newlines        = strings.NewReplacer("\r\n", "\n", "\r", "\n")
	exportHeader    = regexp.MustCompile(`(?m)^\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v\d`)
	exportVersion   = regexp.MustCompile(`Claude Code v([\d.]+)`)
	userMarker      = regexp.MustCompile(`^(?:❯|>) ?(.*)$`)
	assistantMarker = regexp.MustCompile(`^(?:●|⏺) ?(.*)$`)
	userHasText     = regexp.MustCompile(`(?m)^(?:❯|>) \S`)
	replyHasText    = regexp.MustCompile(`(?m)^(?:●|⏺) \S`)
	toolCall        = regexp.MustCompile(`^([A-Z][A-Za-z]*)\((.*)\)\s*$`)
	toolResult      = regexp.MustCompile(`^\s*⎿\s*(.*)$`)
	numbered        = regexp.MustCompile(`^\s{2,}(\d+) ?(.*)$`)
	truncated       = regexp.MustCompile(`…\s*\+?\d+ lines?|ctrl\+o to expand`)
	listItem        = regexp.MustCompile(`^(?:[-*•]|\d+\.) `)
)

func looksLikeExport(text string) bool {
	text = newlines.Replace(text)
	return exportHeader.MatchString(text[:min(600, len(text))]) ||
		userHasText.MatchString(text) && replyHasText.MatchString(text)
}

func unwrap(lines []string) string {
	var out, paragraph []string
	inList := false
	flush := func() {
		if len(paragraph) > 0 {
			separator := " "
			if inList {
				separator = "\n"
			}
			out = append(out, strings.Join(paragraph, separator))
		}
		paragraph, inList = nil, false
	}
	for _, raw := range lines {
		line := strings.TrimRightFunc(raw, unicode.IsSpace)
		first, _ := utf8.DecodeRuneInString(line)
		switch {
		case line == "":
			flush()
		case listItem.MatchString(line):
			if !inList {
				flush()
			}
			inList = true
			paragraph = append(paragraph, line)
		case inList && unicode.IsSpace(first):
			paragraph[len(paragraph)-1] += " " + strings.TrimSpace(line)
		default:
			if inList {
				flush()
			}
			paragraph = append(paragraph, strings.TrimSpace(line))
		}
	}
	flush()
	return strings.Join(out, "\n\n")
}

func writeFrom(name, path string, body []string) *agenttranscript.FileWrite {
	var kind agenttranscript.WriteKind
	switch name {
	case "Write":
		kind = agenttranscript.Create
	case "Update", "Edit", "MultiEdit":
		kind = agenttranscript.Edit
	default:
		return nil
	}
	var out []string
	complete, previous := true, false
	for _, line := range body {
		if truncated.MatchString(line) {
			complete = false
			continue
		}
		if toolResult.MatchString(line) {
			continue
		}
		if match := numbered.FindStringSubmatch(line); len(match) > 0 {
			text := strings.TrimRightFunc(match[2], unicode.IsSpace)
			if strings.Contains(text, "No newline at end of file") || kind == agenttranscript.Edit && !strings.HasPrefix(text, "+") {
				previous = false
				continue
			}
			if kind == agenttranscript.Edit {
				text = text[1:]
			}
			out = append(out, text)
			previous = true
		} else if text := strings.TrimSpace(line); previous && text != "" {
			out[len(out)-1] += text
		}
	}
	return &agenttranscript.FileWrite{Path: strings.TrimSpace(path), Kind: kind, Text: strings.Join(out, "\n"), Complete: complete && len(out) > 0}
}

func readExport(text string, session *agenttranscript.Session) {
	lines := strings.Split(newlines.Replace(text), "\n")
	if match := exportVersion.FindStringSubmatch(strings.Join(lines[:min(len(lines), 8)], "\n")); len(match) > 0 {
		session.HarnessVersion = match[1]
	}
	for _, line := range lines[:min(len(lines), 6)] {
		line = strings.TrimLeftFunc(line, func(r rune) bool {
			return unicode.IsSpace(r) || strings.ContainsRune("▐▛█▜▝▘▀▄▌▗▖", r)
		})
		if label, _, ok := strings.Cut(line, " · "); ok && !strings.Contains(line, "Claude Code v") {
			session.Model = strings.TrimSpace(label)
			break
		}
	}
	var role agenttranscript.Role
	var first string
	var body []string
	current := -1
	flush := func() {
		if role == "" {
			return
		}
		proseLines := []string{first}
		if role == agenttranscript.User {
			for _, line := range body {
				if strings.TrimSpace(line) == "" {
					break
				}
				proseLines = append(proseLines, strings.TrimPrefix(line, "  "))
			}
			prose := strings.TrimSpace(strings.ReplaceAll(unwrap(proseLines), "\n\n", " "))
			session.Turns = append(session.Turns, newTurn(role, prose, "", ""))
			current = -1
			return
		}
		if current < 0 {
			current = len(session.Turns)
			session.Turns = append(session.Turns, newTurn(role, "", "", session.Model))
		}
		turn := &session.Turns[current]
		if call := toolCall.FindStringSubmatch(first); len(call) > 0 {
			if write := writeFrom(call[1], call[2], body); write != nil {
				turn.Files = append(turn.Files, *write)
			}
		} else {
			for _, line := range body {
				proseLines = append(proseLines, strings.TrimPrefix(line, "  "))
			}
			appendText(turn, unwrap(proseLines))
		}
	}
	for _, line := range lines {
		switch {
		case userMarker.MatchString(line):
			flush()
			role, first, body = agenttranscript.User, userMarker.FindStringSubmatch(line)[1], nil
		case assistantMarker.MatchString(line):
			flush()
			role, first, body = agenttranscript.Assistant, assistantMarker.FindStringSubmatch(line)[1], nil
		case strings.HasPrefix(line, "✻ "):
			flush()
			role, first, body = "", "", nil
		case role != "":
			body = append(body, line)
		}
	}
	flush()
}
