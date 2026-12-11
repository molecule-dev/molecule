package aitools

import (
	"context"
	"fmt"
	"regexp"
	"strings"
)

// ServerOverBudgetAdvice is the closing advice on an over-budget message for a server start.
const ServerOverBudgetAdvice = "A server is not a bigger unit to split: it never exits, so stopped here it reports nothing. " +
	"Start it with `run_in_background: true` (it keeps serving and hands back a task id to " +
	"`wait_for_task`), or probe the API already running on :4000."

var (
	serverBackgroundDetacherRE = regexp.MustCompile(`\b(?:nohup|setsid)\b`)
	serverProgramCoreRE        = regexp.MustCompile(`\bserver\.[cm]?[jt]s\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve|preview)\b|\bvite\s+(?:preview|dev|serve)\b|\bnext\s+(?:start|dev)\b|\b(?:uvicorn|gunicorn)\b|\bflask\s+run\b|\bpython\d?\s+-m\s+http\.server\b`)
	serverViteWordRE           = regexp.MustCompile(`\bvite\b`)
	serverViteBuildOrOptRE     = regexp.MustCompile(`^\s+(?:build|optimize)\b`)
	serverScriptFileRE         = regexp.MustCompile(`\.(?:[cm]?[jt]s|tsx)$`)
	serverTestFileRE           = regexp.MustCompile(`(?:^|/)__tests__/|\.(?:test|spec)\.[cm]?[jt]sx?$`)
	serverServeScriptsRE       = regexp.MustCompile(`^(?:start|dev|serve|preview)$`)
	serverTestRunnersRE        = regexp.MustCompile(`^(?:hurl|jest|mocha|playwright|vitest)$`)
	serverStartsListeningRE    = regexp.MustCompile(`\b(?:server|app)\.listen\s*\(`)
	serverNodeInlineFlagRE     = regexp.MustCompile(`^(?:-[A-Za-z]*[ep]|--(?:eval|print)(?:=|$))`)
	serverPythonInlineFlagRE   = regexp.MustCompile(`^-[A-Za-z]*c$`)
	serverPythonProgramRE      = regexp.MustCompile(`^python(?:3(?:\.\d+)?)?$`)
	serverNodeProgramRE        = regexp.MustCompile(`^node(?:js)?$`)
	serverNodeCheckFlagRE      = regexp.MustCompile(`^(?:-c|--check)$`)
	serverNodeExecFlagRE       = regexp.MustCompile(`^(?:-r(?:.|$)|--require(?:=|$)|--import(?:=|$)|--experimental-loader(?:=|$)|--loader(?:=|$))`)
	serverPkgManagerRE         = regexp.MustCompile(`^(?:npm|pnpm|yarn|bun)$`)
)

var serverScriptRunners = map[string]bool{
	"bun":     true,
	"deno":    true,
	"node":    true,
	"nodejs":  true,
	"tsx":     true,
	"ts-node": true,
}

var serverProgramsSet = map[string]bool{
	"bun":      true,
	"deno":     true,
	"flask":    true,
	"gunicorn": true,
	"next":     true,
	"node":     true,
	"nodejs":   true,
	"python":   true,
	"python3":  true,
	"tsx":      true,
	"ts-node":  true,
	"uvicorn":  true,
	"vite":     true,
}

// IsBackgrounded reports whether text contains a background launch (`&`, not `&&` or `2>&1`, or `nohup`/`setsid`),
// matching TS `BACKGROUNDED.test(text)`.
func IsBackgrounded(text string) bool {
	if serverBackgroundDetacherRE.MatchString(text) {
		return true
	}
	for i := 0; i < len(text); i++ {
		if text[i] != '&' {
			continue
		}
		if i > 0 && (text[i-1] == '&' || text[i-1] == '>') {
			continue
		}
		if i+1 < len(text) && (text[i+1] == '&' || text[i+1] == '>') {
			continue
		}
		return true
	}
	return false
}

// MatchesServerProgram reports whether text matches TS `SERVER_PROGRAM.test(text)`.
func MatchesServerProgram(text string) bool {
	if serverProgramCoreRE.MatchString(text) {
		return true
	}
	for _, loc := range serverViteWordRE.FindAllStringIndex(text, -1) {
		after := text[loc[1]:]
		if len(after) > 0 {
			b := after[0]
			if b == '.' || b == '-' || b == '_' || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') {
				continue
			}
			if serverViteBuildOrOptRE.MatchString(after) {
				continue
			}
		}
		return true
	}
	return false
}

func bareShellWord(word string) string {
	if len(word) >= 2 && ((word[0] == '\'' && word[len(word)-1] == '\'') || (word[0] == '"' && word[len(word)-1] == '"')) {
		return word[1 : len(word)-1]
	}
	return word
}

func isServerInlineProgram(seg CommandSegment) bool {
	flagRE := serverNodeInlineFlagRE
	if serverPythonProgramRE.MatchString(seg.Program) {
		flagRE = serverPythonInlineFlagRE
	}
	for _, word := range seg.Args {
		arg := bareShellWord(word)
		if arg == "-" || flagRE.MatchString(arg) {
			return true
		}
	}
	return false
}

func isNodeSyntaxCheck(seg CommandSegment) bool {
	if !serverNodeProgramRE.MatchString(seg.Program) {
		return false
	}
	check := false
	for _, arg := range seg.Args {
		word := bareShellWord(arg)
		if word == "--" || !strings.HasPrefix(word, "-") {
			return check
		}
		if serverNodeExecFlagRE.MatchString(word) {
			return false
		}
		if serverNodeCheckFlagRE.MatchString(word) {
			check = true
		}
	}
	return false
}

func runsServerProgram(seg CommandSegment) bool {
	if serverTestRunnersRE.MatchString(seg.Program) {
		return false
	}
	if serverPkgManagerRE.MatchString(seg.Program) {
		words := make([]string, len(seg.Args))
		for i, a := range seg.Args {
			words[i] = bareShellWord(a)
		}
		script := ""
		if len(words) > 0 {
			if words[0] == "run" {
				if len(words) > 1 {
					script = words[1]
				}
			} else {
				script = words[0]
			}
		}
		if script != "" && serverServeScriptsRE.MatchString(script) {
			return true
		}
	}
	if !serverProgramsSet[seg.Program] {
		return false
	}
	if isServerInlineProgram(seg) || isNodeSyntaxCheck(seg) {
		return false
	}
	return MatchesServerProgram(seg.Text)
}

func serverScriptPath(seg CommandSegment) string {
	if !serverScriptRunners[seg.Program] {
		return ""
	}
	if isServerInlineProgram(seg) || isNodeSyntaxCheck(seg) {
		return ""
	}
	for _, arg := range seg.Args {
		word := bareShellWord(arg)
		if strings.HasPrefix(word, "-") {
			continue
		}
		if serverScriptFileRE.MatchString(word) && !serverTestFileRE.MatchString(word) {
			return word
		}
	}
	return ""
}

// StartsServerProgram reports whether command starts a server that stays up in the foreground.
func StartsServerProgram(command string) bool {
	text := WithoutHeredocs(command)
	if IsBackgrounded(text) {
		return false
	}
	for _, seg := range CommandSegments(text) {
		if runsServerProgram(seg) {
			return true
		}
	}
	return false
}

// ForegroundServer describes a foreground command that starts a server.
type ForegroundServer struct {
	Program string `json:"program"`
}

// ForegroundServerCommand classifies a foreground command that starts a server,
// optionally reading script files via readScript to detect server imports or .listen().
func ForegroundServerCommand(ctx context.Context, command string, readScript func(ctx context.Context, path string) (string, error)) *ForegroundServer {
	text := WithoutHeredocs(command)
	if IsBackgrounded(text) {
		return nil
	}
	for _, seg := range CommandSegments(text) {
		if runsServerProgram(seg) {
			return &ForegroundServer{Program: seg.Program}
		}
		script := serverScriptPath(seg)
		if script == "" || readScript == nil {
			continue
		}
		source, err := readScript(ctx, script)
		if err != nil {
			continue
		}
		if MatchesServerProgram(source) || serverStartsListeningRE.MatchString(source) {
			return &ForegroundServer{Program: seg.Program + " " + script}
		}
	}
	return nil
}

// ForegroundBrowserProbeCommand detects a foreground command running a standalone
// script that launches a Playwright browser and never closes it (TS foregroundBrowserProbe).
func ForegroundBrowserProbeCommand(ctx context.Context, command string, readScript func(ctx context.Context, path string) (string, error)) *ForegroundBrowserProbe {
	text := WithoutHeredocs(command)
	if IsBackgrounded(text) {
		return nil
	}
	for _, seg := range CommandSegments(text) {
		script := serverScriptPath(seg)
		if script == "" || readScript == nil {
			continue
		}
		source, err := readScript(ctx, script)
		if err != nil {
			continue
		}
		if leak := StandaloneBrowserLeak(source); leak != nil {
			return &ForegroundBrowserProbe{
				BrowserProbeLeak: *leak,
				Script:           script,
			}
		}
	}
	return nil
}

// ServerCommandRefusal formats the refusal sentence for a foreground server start.
func ServerCommandRefusal(server ForegroundServer, budgetSeconds int) string {
	return fmt.Sprintf(
		"`%s` starts a server, and a server never exits: run in the foreground it "+
			"would hold this tool for its whole %d s budget and return nothing. Start it "+
			"with `run_in_background: true` and collect it with `wait_for_task`, or probe the API already "+
			"running on :4000 with a command that finishes.",
		server.Program, budgetSeconds,
	)
}
