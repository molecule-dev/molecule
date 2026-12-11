package aitools

import (
	"fmt"
	"path"
	"regexp"
	"strings"
)

// InlineScriptBudgetMS is the runaway detector ceiling for local inline text transforms.
const InlineScriptBudgetMS = 20_000

var inlineInterpreters = map[string]bool{
	"python": true,
	"node":   true,
	"nodejs": true,
	"perl":   true,
	"ruby":   true,
	"php":    true,
}

var (
	inlinePythonRE         = regexp.MustCompile(`^python(?:3(?:\.\d+)?)?$`)
	inlineFlagRE           = regexp.MustCompile(`^(?:-[A-Za-z]*[ce]|--(?:eval|print)(?:=|$))`)
	inlineHeredocRE        = regexp.MustCompile(`^<<-?\s*['"]?[A-Za-z_]`)
	inlineExternalEffectRE = regexp.MustCompile(`(?i)\b(?:curl|wget|aria2c|rsync|scp|sftp|ftp|ssh|urllib3?|httpx|aiohttp|axios|requests|fetch|XMLHttpRequest|socket|net\.connect|https?://|npm|npx|pnpm|yarn|bun|pip3?|conda|cargo|gem|composer|playwright|vitest|jest|hurl|vite|tsc|webpack|esbuild|rollup|docker|cmake|gradle|mvn|make|subprocess|Popen|child_process|execSync|spawnSync|git|psql|mysql|mongosh?|redis-cli|sqlite3)\b|\bos\.system\b|\b(?:http\.server|flask|fastapi|uvicorn|gunicorn)\b|/dev/(?:tcp|udp)`)
)

var inlineLocalUtilities = map[string]bool{
	"cat":   true,
	"cd":    true,
	"cp":    true,
	"echo":  true,
	"grep":  true,
	"head":  true,
	"ls":    true,
	"mkdir": true,
	"mv":    true,
	"rm":    true,
	"sort":  true,
	"tail":  true,
	"test":  true,
	"wc":    true,
}

func stripMatchingQuotes(arg string) string {
	if len(arg) >= 2 && ((arg[0] == '"' && arg[len(arg)-1] == '"') || (arg[0] == '\'' && arg[len(arg)-1] == '\'')) {
		return arg[1 : len(arg)-1]
	}
	return arg
}

func inlineProgram(seg CommandSegment) string {
	name := path.Base(seg.Program)
	if !inlinePythonRE.MatchString(name) && !inlineInterpreters[name] {
		return ""
	}
	for _, rawArg := range seg.Args {
		arg := stripMatchingQuotes(rawArg)
		if arg == "-" || inlineHeredocRE.MatchString(arg) || inlineFlagRE.MatchString(arg) {
			return name
		}
	}
	return ""
}

// InlineLocalScriptCommand returns the interpreter name when the entire command is
// a proven-local inline text transform eligible for InlineScriptBudgetMS, or "" otherwise.
func InlineLocalScriptCommand(command string) string {
	if strings.TrimSpace(command) == "" {
		return ""
	}
	if inlineExternalEffectRE.MatchString(command) {
		return ""
	}
	if IsSuiteRunCommand(command) || StartsServerProgram(command) {
		return ""
	}
	interpreter := ""
	for _, seg := range CommandSegments(command) {
		if inline := inlineProgram(seg); inline != "" {
			if interpreter == "" {
				interpreter = inline
			}
			continue
		}
		if !inlineLocalUtilities[seg.Program] {
			return ""
		}
	}
	return interpreter
}

// InlineScriptRunawaySentence formats the cut-run advice for a runaway local inline script.
func InlineScriptRunawaySentence(interpreter string, seconds int) string {
	return fmt.Sprintf(
		"%s ran %d s without finishing on a local text transform — that is a "+
			"runaway (e.g. regex backtracking on a large file), not slow work; do not move it to the "+
			"background. Rewrite the transform (a non-backtracking pattern, or a plain string split), "+
			"or check whether the step is needed at all.",
		interpreter, seconds,
	)
}
