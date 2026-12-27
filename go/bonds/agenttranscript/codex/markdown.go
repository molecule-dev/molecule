package codex

import (
	"regexp"
	"slices"
	"strings"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

var bareRoleHeading = regexp.MustCompile(`^## (User|Activity)[\t\r ]*$`)
var assistantRoleHeading = regexp.MustCompile(`^## Assistant(?:\s*(?:\(([^()\n]+)\)|\[([^\[\]\n]+)\]|(?:·|—|–|\|| - )\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)))?[\t\r ]*$`)
var headerMetaKV = regexp.MustCompile(`(?i)^(model|started|started_at|started at|date)\s*:\s*(.+)$`)
var fenceLine = regexp.MustCompile(`^\s*(?:` + "```" + `|~~~)`)
var normalized = strings.NewReplacer("\r\n", "\n", "\r", "\n")

func matchMarkdownRole(line string) (role string, model string, ok bool) {
	if m := bareRoleHeading.FindStringSubmatch(line); m != nil {
		return m[1], "", true
	}
	if m := assistantRoleHeading.FindStringSubmatch(line); m != nil {
		for _, g := range m[1:] {
			if trimmed := strings.TrimSpace(g); trimmed != "" {
				return "Assistant", trimmed, true
			}
		}
		return "Assistant", "", true
	}
	return "", "", false
}

func parseHeaderMeta(lines []string) (model string, startedAt string) {
	for _, raw := range lines {
		cleaned := strings.TrimSpace(raw)
		cleaned = strings.TrimPrefix(cleaned, "- ")
		cleaned = strings.TrimPrefix(cleaned, "* ")
		if strings.HasPrefix(cleaned, "**") {
			if end := strings.Index(cleaned[2:], "**"); end > 0 {
				cleaned = cleaned[2:2+end] + cleaned[4+end:]
			}
		}
		m := headerMetaKV.FindStringSubmatch(cleaned)
		if m == nil {
			continue
		}
		key := strings.ToLower(m[1])
		val := strings.TrimSpace(strings.Trim(strings.TrimSpace(m[2]), "\"'`"))
		if val == "" {
			continue
		}
		if key == "model" && model == "" {
			model = val
		} else if key != "model" && startedAt == "" {
			startedAt = val
		}
	}
	return model, startedAt
}

func looksLikeMarkdown(text string) bool {
	text = normalized.Replace(text)
	if strings.TrimRightFunc(firstLine(text), unicode.IsSpace) != "# Codex conversation" {
		return false
	}
	inFence := false
	for line := range strings.SplitSeq(text, "\n") {
		if fenceLine.MatchString(line) {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if role, _, ok := matchMarkdownRole(line); ok && (role == "User" || role == "Assistant") {
			return true
		}
	}
	return false
}

func readMarkdown(text string, session *agenttranscript.Session) {
	allLines := strings.Split(normalized.Replace(text), "\n")
	var preamble []string
	for _, line := range allLines {
		if _, _, ok := matchMarkdownRole(line); ok {
			break
		}
		preamble = append(preamble, line)
	}
	headerModel, startedAt := parseHeaderMeta(preamble)
	if startedAt != "" {
		session.StartedAt = startedAt
	}

	var role, sectionModel, body string
	current := -1
	flush := func() {
		if role == "" {
			return
		}
		if role == "User" {
			if typed := strings.TrimSpace(body); typed != "" {
				session.Turns = append(session.Turns, newTurn(agenttranscript.User, typed, "", ""))
			}
			current = -1
			return
		}
		turnModel := sectionModel
		if turnModel == "" {
			turnModel = headerModel
		}
		if current < 0 || (role == "Assistant" && session.Turns[current].Model != turnModel) {
			current = len(session.Turns)
			session.Turns = append(session.Turns, newTurn(agenttranscript.Assistant, "", "", turnModel))
		}
		turn := &session.Turns[current]
		if role == "Assistant" {
			appendText(&turn.Text, strings.TrimSpace(body))
		} else {
			turn.Files = append(turn.Files, writesOfActivity(strings.Split(body, "\n"))...)
		}
	}
	var lines []string
	inFence := false
	for _, line := range allLines {
		if fenceLine.MatchString(line) {
			inFence = !inFence
			if role != "" {
				lines = append(lines, line)
			}
			continue
		}
		if !inFence {
			if nextRole, nextModel, ok := matchMarkdownRole(line); ok {
				body = strings.Join(lines, "\n")
				flush()
				lines = nil
				role = nextRole
				sectionModel = nextModel
				continue
			}
		}
		if role != "" {
			lines = append(lines, line)
		}
	}
	body = strings.Join(lines, "\n")
	flush()
	session.Turns = slices.DeleteFunc(session.Turns, func(turn agenttranscript.Turn) bool {
		return turn.Role == agenttranscript.Assistant && turn.Text == "" && len(turn.Files) == 0
	})
	if headerModel != "" {
		session.Model = headerModel
	} else {
		var uniform string
		hasAssistant := false
		same := true
		for _, turn := range session.Turns {
			if turn.Role != agenttranscript.Assistant {
				continue
			}
			if !hasAssistant {
				hasAssistant = true
				uniform = turn.Model
			} else if turn.Model != uniform {
				same = false
				break
			}
		}
		if hasAssistant && same && uniform != "" {
			session.Model = uniform
		}
	}
}
