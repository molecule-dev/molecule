package aitools

import (
	"regexp"
	"slices"
	"sort"
	"strings"
)

var requestShellMetaRE = regexp.MustCompile(`[\s;&|<>()]`)

// literalShellWord decodes a static POSIX shell word without evaluating expansions or substitutions.
func literalShellWord(word string) (string, bool) {
	var quote byte
	var out strings.Builder
	for i := 0; i < len(word); i++ {
		ch := word[i]
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			} else {
				out.WriteByte(ch)
			}
		} else if ch == '\\' {
			i++
			if i >= len(word) {
				return "", false
			}
			next := word[i]
			if quote == '"' && next != '$' && next != '`' && next != '"' && next != '\\' && next != '\n' {
				out.WriteByte('\\')
			}
			if next != '\n' {
				out.WriteByte(next)
			}
		} else if quote != 0 && ch == quote {
			quote = 0
		} else if quote == 0 && (ch == '\'' || ch == '"') {
			quote = ch
		} else if ch == '$' || ch == '`' || (quote == 0 && requestShellMetaRE.MatchString(string(ch))) {
			return "", false
		} else {
			out.WriteByte(ch)
		}
	}
	if quote != 0 {
		return "", false
	}
	return out.String(), true
}

func escapeJSRegexLiteral(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\':
			b.WriteByte('\\')
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// RequestExclusionPattern combines literal test titles excluded by a request with
// any existing --grep-invert / -G pattern on a Playwright command. Returns ("", false)
// when no change should be applied.
func RequestExclusionPattern(args []string, titles []string) (string, bool) {
	seen := make(map[string]bool)
	var excluded []string
	for _, title := range titles {
		if strings.TrimSpace(title) == "" || seen[title] {
			continue
		}
		seen[title] = true
		excluded = append(excluded, title)
	}
	if len(excluded) == 0 || slices.Contains(args, "--") {
		return "", false
	}
	pattern := ""
	patternOK := true
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--grep-invert" || arg == "-G" {
			i++
			next := ""
			if i < len(args) {
				next = args[i]
			}
			pattern, patternOK = literalShellWord(next)
		} else if strings.HasPrefix(arg, "--grep-invert=") {
			pattern, patternOK = literalShellWord(arg[len("--grep-invert="):])
		} else if strings.HasPrefix(arg, "-G") && len(arg) > 2 {
			pattern, patternOK = literalShellWord(arg[2:])
		}
	}
	if !patternOK {
		return "", false
	}
	if pattern != "" {
		re, err := regexp.Compile(pattern)
		if err != nil {
			return "", false
		}
		allMatched := true
		for _, title := range excluded {
			if !re.MatchString(title) {
				allMatched = false
				break
			}
		}
		if allMatched {
			return "", false
		}
	}
	parts := make([]string, len(excluded))
	for i, title := range excluded {
		parts[i] = "(?:" + escapeJSRegexLiteral(title) + ")$"
	}
	literal := strings.Join(parts, "|")
	if pattern != "" {
		return "(?:" + pattern + ")|(?:" + literal + ")", true
	}
	return literal, true
}

// RequestScopedCommand prepares request exclusions for a foreground or detached
// Playwright command. Returns the rewritten command and an optional note.
func RequestScopedCommand(command string, titles []string, quote func(string) string) (string, string) {
	if len(titles) == 0 || CommandRunsNoTests(command) {
		return command, ""
	}
	if quote == nil {
		quote = ShellQuote
	}
	type placement struct {
		at      int
		pattern string
	}
	var placements []placement
	for _, located := range LocatedCommandSegments(command) {
		if located.Segment == nil || located.Segment.Program != "playwright" || len(located.Segment.Args) == 0 || located.Segment.Args[0] != "test" {
			continue
		}
		if located.Start == nil || located.End == nil {
			continue
		}
		pattern, ok := RequestExclusionPattern(located.Segment.Args, titles)
		if !ok {
			continue
		}
		at, atOK := StatementArgumentEnd(command, *located.Start, *located.End)
		if atOK {
			placements = append(placements, placement{at: at, pattern: pattern})
		}
	}
	sort.Slice(placements, func(i, j int) bool { return placements[i].at > placements[j].at })
	out := command
	for _, p := range placements {
		out = out[:p.at] + " --grep-invert " + quote(p.pattern) + out[p.at:]
	}
	if len(placements) > 0 {
		return out, "Applied the test titles the request excludes before this walk starts; existing exclusions remain in effect."
	}
	return out, ""
}
