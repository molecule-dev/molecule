package aitools

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

type CutReason string

const (
	CutAtBudget                   = "cut_at_budget"
	CommandStateRan               = "ran"
	ToolBudget          CutReason = "tool-budget"
	CommandTimeout      CutReason = "command-timeout"
	ExternalProcessStop CutReason = "process-stop"
)

// RunObservation carries the runner's measured timing and the execution plan's limits.
// FilteredOutput means the command's last stage may report its own exit status.
type RunObservation struct {
	Stdout, Stderr string
	RawOutput      *string
	ExitCode       *int
	Elapsed        time.Duration
	ToolBudget     time.Duration
	CommandLimit   time.Duration
	RunsTests      bool
	FilteredOutput bool
	InlineScript   string
	BrowserProbe   string
	// Sanitize optionally supplies safe diagnostic text for the last output line.
	Sanitize func(string) string
}

// CutRun records an unfinished execution and the progress established by its output.
type CutRun struct {
	Seconds      float64   `json:"seconds"`
	StoppedBy    CutReason `json:"stoppedBy"`
	Background   bool      `json:"background"`
	ExitCode     *int      `json:"exitCode"`
	Ran          *int      `json:"ran"`
	Total        *int      `json:"total"`
	Noun         string    `json:"noun"`
	Doing        *string   `json:"doing"`
	InlineScript *string   `json:"inlineScript,omitempty"`
	BrowserProbe *string   `json:"browserProbe,omitempty"`
}

var (
	hurlFinishedFile   = regexp.MustCompile(`(?m)^(?:Success|Failure)\s+(\S+)`)
	playwrightProgress = regexp.MustCompile(`(?m)^\s*\[(\d+)/(\d+)\]`)
)

// CommandCutRun distinguishes a completed run from a stop supported by timing or runner evidence.
func CommandCutRun(observation RunObservation) *CutRun {
	if observation.Elapsed < 0 || observation.ToolBudget < 0 || observation.CommandLimit < 0 {
		return nil
	}
	text := observation.Stdout + "\n" + observation.Stderr
	detected := text
	if observation.RawOutput != nil {
		detected = *observation.RawOutput
	}
	summary := SummarizeSuite(detected)
	if summary != nil && summary.Finished {
		return nil
	}
	duration, reason, code := cutCause(observation, summary)
	if reason == "" {
		return nil
	}
	ran, total, noun := cutProgress(detected, summary, observation.RunsTests)
	cut := &CutRun{Seconds: duration.Seconds(), StoppedBy: reason, Background: observation.ToolBudget == 0,
		ExitCode: code, Ran: ran, Total: total, Noun: noun, Doing: lastSafeOutput(text, observation.Sanitize)}
	if observation.InlineScript != "" {
		script := observation.InlineScript
		cut.InlineScript = &script
	}
	if observation.BrowserProbe != "" {
		probe := observation.BrowserProbe
		cut.BrowserProbe = &probe
	}
	return cut
}

func cutCause(run RunObservation, summary *SuiteSummary) (time.Duration, CutReason, *int) {
	code := run.ExitCode
	toolExpired := run.ToolBudget > 0 && run.Elapsed >= run.ToolBudget
	commandExpired := run.CommandLimit > 0 && run.Elapsed >= run.CommandLimit &&
		(run.ToolBudget == 0 || run.CommandLimit < run.ToolBudget)
	if toolExpired && code != nil && *code == 124 {
		return run.ToolBudget, ToolBudget, code
	}
	if commandExpired {
		if run.ToolBudget > 0 && code != nil && *code == 124 {
			return run.CommandLimit, CommandTimeout, code
		}
		return run.CommandLimit, CommandTimeout, suiteExitAfterCut(code, run.FilteredOutput)
	}
	if toolExpired && run.FilteredOutput {
		return run.ToolBudget, ToolBudget, suiteExitAfterCut(code, false)
	}
	if run.RunsTests && summary != nil && summary.Announced != nil {
		if toolExpired {
			return run.ToolBudget, ToolBudget, suiteExitAfterCut(code, run.FilteredOutput)
		}
		seconds := run.Elapsed.Round(time.Second)
		return max(time.Second, seconds), ExternalProcessStop, suiteExitAfterCut(code, run.FilteredOutput)
	}
	return 0, "", nil
}

func suiteExitAfterCut(code *int, filtered bool) *int {
	if code == nil || *code == 0 || filtered {
		return nil
	}
	return code
}

func cutProgress(text string, summary *SuiteSummary, runsTests bool) (ran, total *int, noun string) {
	files := make(map[string]bool)
	for _, record := range hurlFinishedFile.FindAllStringSubmatch(text, -1) {
		files[record[1]] = true
	}
	if count := len(files); count != 0 {
		return &count, nil, "files"
	}
	if summary != nil && summary.Announced != nil {
		return &summary.Accounted, summary.Announced, "tests"
	}
	if progress := playwrightProgress.FindAllStringSubmatch(text, -1); len(progress) > 0 {
		last := progress[len(progress)-1]
		count, countErr := strconv.Atoi(last[1])
		later, totalErr := strconv.Atoi(last[2])
		if countErr == nil && totalErr == nil {
			return &count, &later, "tests"
		}
	}
	if runsTests {
		return nil, nil, "tests"
	}
	return nil, nil, "files"
}

func lastSafeOutput(text string, sanitize func(string) string) *string {
	if sanitize == nil {
		return nil
	}
	var last string
	for part := range strings.SplitSeq(sanitize(text), "\n") {
		line := strings.TrimSpace(part)
		if line != "" {
			last = line
		}
	}
	if last == "" {
		return nil
	}
	characters := utf16.Encode([]rune(last))
	if len(characters) > 180 {
		last = string(utf16.Decode(characters[:177])) + "…"
	}
	return &last
}

// CommandRunState reads whether a command result ended normally or was cut at budget.
func CommandRunState(result map[string]any) string {
	if result == nil {
		return CommandStateRan
	}
	if status, ok := result["status"].(string); ok && status == CutAtBudget {
		return CutAtBudget
	}
	return CommandStateRan
}

// CutRunFacts extracts normalized stopped-run facts from a command result map,
// or nil when the result does not record a cut_at_budget run.
func CutRunFacts(result map[string]any) *CutRun {
	if CommandRunState(result) != CutAtBudget {
		return nil
	}
	raw, ok := result["cutRun"].(map[string]any)
	if !ok || raw == nil {
		return nil
	}
	seconds, ok := cutFloat(raw["seconds"])
	if !ok {
		return nil
	}
	stoppedBy, ok := raw["stoppedBy"].(string)
	if !ok || stoppedBy == "" {
		return nil
	}
	noun := "files"
	if n, ok := raw["noun"].(string); ok && n == "tests" {
		noun = "tests"
	}
	background, _ := raw["background"].(bool)
	cut := &CutRun{
		Seconds:    seconds,
		StoppedBy:  CutReason(stoppedBy),
		Background: background,
		ExitCode:   cutIntPtr(raw["exitCode"]),
		Ran:        cutIntPtr(raw["ran"]),
		Total:      cutIntPtr(raw["total"]),
		Noun:       noun,
	}
	if doing, ok := raw["doing"].(string); ok && doing != "" {
		cut.Doing = &doing
	}
	if script, ok := raw["inlineScript"].(string); ok && script != "" {
		cut.InlineScript = &script
	}
	if probe, ok := raw["browserProbe"].(string); ok && probe != "" {
		cut.BrowserProbe = &probe
	}
	return cut
}

func cutFloat(value any) (float64, bool) {
	switch n := value.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	default:
		return 0, false
	}
}

func cutIntPtr(value any) *int {
	switch n := value.(type) {
	case int:
		v := n
		return &v
	case int64:
		v := int(n)
		return &v
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return nil
		}
		v := int(n)
		return &v
	default:
		return nil
	}
}

// CutRunSentence formats the quotable one-sentence explanation for a stopped run.
func CutRunSentence(run CutRun) string {
	secs := strconv.FormatFloat(run.Seconds, 'f', -1, 64)
	var by string
	switch run.StoppedBy {
	case ToolBudget:
		by = "this tool's limit"
	case CommandTimeout:
		if run.Background {
			by = fmt.Sprintf("the command's own `timeout %s`, which killed it at %s s", secs, secs)
		} else {
			by = fmt.Sprintf("its own `timeout %s`", secs)
		}
	default:
		by = "a process kill outside this tool (no `timeout` of its own and no limit of this tool had fired)"
	}
	var next string
	switch {
	case run.InlineScript != nil && *run.InlineScript != "":
		next = "do not run it in the background — the transform is stuck, not slow"
	case run.BrowserProbe != nil && *run.BrowserProbe != "":
		next = fmt.Sprintf("do not run it in the background — the browser (`%s`) is never closed, so it would hang there too; close it in a `finally` block, or let the Playwright runner's browser fixture own it", *run.BrowserProbe)
	case run.Background:
		if run.StoppedBy == CommandTimeout {
			next = "drop the `timeout` prefix and send it again — in the background a run is bounded by `wait_for_task` and the turn's deadline, not by this tool's ceiling, so the bound you wrote is what killed it"
		} else {
			next = "send it again when you are ready"
		}
	default:
		next = "run it in the background (run_in_background + wait_for_task)"
	}
	var lead string
	if run.Ran != nil && run.Total != nil {
		missing := *run.Total - *run.Ran
		verb := "have"
		if missing == 1 {
			verb = "has"
		}
		lead = fmt.Sprintf("Ran %d of %d %s in %s s and was stopped by %s — the %d it never reached %s not run; %s",
			*run.Ran, *run.Total, run.Noun, secs, by, missing, verb, next)
	} else if run.Ran != nil {
		lead = fmt.Sprintf("Ran %d %s in %s s and was stopped by %s — the rest have not run; %s",
			*run.Ran, run.Noun, secs, by, next)
	} else {
		lead = fmt.Sprintf("This run was stopped after %ss (%s) before it finished; %s", secs, by, next)
	}
	doing := ""
	if run.Doing != nil && *run.Doing != "" {
		doing = fmt.Sprintf(" The last thing it was doing: %s.", *run.Doing)
	}
	code := ""
	if run.ExitCode == nil {
		code = " It has no exit code of its own to report — the one this pipeline produced belongs to the filter, not to the run."
	}
	return lead + "." + doing + code
}
