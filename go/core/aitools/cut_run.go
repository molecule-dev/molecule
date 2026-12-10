package aitools

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

type CutReason string

const (
	CutAtBudget                   = "cut_at_budget"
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
	// Sanitize optionally supplies safe diagnostic text for the last output line.
	Sanitize func(string) string
}

// CutRun records an unfinished execution and the progress established by its output.
type CutRun struct {
	Seconds    float64   `json:"seconds"`
	StoppedBy  CutReason `json:"stoppedBy"`
	Background bool      `json:"background"`
	ExitCode   *int      `json:"exitCode"`
	Ran        *int      `json:"ran"`
	Total      *int      `json:"total"`
	Noun       string    `json:"noun"`
	Doing      *string   `json:"doing"`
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
	return &CutRun{Seconds: duration.Seconds(), StoppedBy: reason, Background: observation.ToolBudget == 0,
		ExitCode: code, Ran: ran, Total: total, Noun: noun, Doing: lastSafeOutput(text, observation.Sanitize)}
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
