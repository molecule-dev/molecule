package codex

import (
	"regexp"
	"slices"
	"strings"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

var exportSpeaker = regexp.MustCompile(`(?m)^## (User|Assistant)[\t\r ]*$`)
var normalized = strings.NewReplacer("\r\n", "\n", "\r", "\n")

func looksLikeMarkdown(text string) bool {
	text = normalized.Replace(text)
	return strings.TrimRightFunc(firstLine(text), unicode.IsSpace) == "# Codex conversation" && exportSpeaker.MatchString(text)
}

func readMarkdown(text string, session *agenttranscript.Session) {
	var role, body string
	current := -1
	flush := func() {
		if role == "" {
			return
		}
		if role == "## User" {
			if typed := strings.TrimSpace(body); typed != "" {
				session.Turns = append(session.Turns, newTurn(agenttranscript.User, typed, "", ""))
			}
			current = -1
			return
		}
		if current < 0 {
			current = len(session.Turns)
			session.Turns = append(session.Turns, newTurn(agenttranscript.Assistant, "", "", ""))
		}
		turn := &session.Turns[current]
		if role == "## Assistant" {
			appendText(&turn.Text, strings.TrimSpace(body))
		} else {
			turn.Files = append(turn.Files, writesOfActivity(strings.Split(body, "\n"))...)
		}
	}
	var lines []string
	for line := range strings.SplitSeq(normalized.Replace(text), "\n") {
		switch heading := strings.TrimRightFunc(line, unicode.IsSpace); heading {
		case "## User", "## Assistant", "## Activity":
			body = strings.Join(lines, "\n")
			flush()
			lines = nil
			role = heading
		default:
			if role != "" {
				lines = append(lines, line)
			}
		}
	}
	body = strings.Join(lines, "\n")
	flush()
	session.Turns = slices.DeleteFunc(session.Turns, func(turn agenttranscript.Turn) bool {
		return turn.Role == agenttranscript.Assistant && turn.Text == "" && len(turn.Files) == 0
	})
}
