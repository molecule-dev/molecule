package aitools

import (
	"math"
	"regexp"
	"strconv"
)

// SuiteSummary reconciles the runner's closing counts with its announced total.
type SuiteSummary struct {
	Announced *int `json:"announced"`
	Accounted int  `json:"accounted"`
	Finished  bool `json:"finished"`
}

const suiteStatus = `(?:passed|failed|flaky|skipped|interrupted|timed out|did not run)`

var (
	suiteAnnounced    = regexp.MustCompile(`(?m)^\s*Running\s+(\d+)\s+tests?\s+using\b`)
	suiteClosing      = regexp.MustCompile(`(?m)^\s*(\d+)\s+` + suiteStatus + `\b`)
	suiteRestore      = regexp.MustCompile(`\[run tally\]\s*([^\n]*)`)
	suiteInlineStatus = regexp.MustCompile(`(\d+)\s+` + suiteStatus + `\b`)
	vitestClosing     = regexp.MustCompile(`(?m)^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$`)
	vitestStatus      = regexp.MustCompile(`(\d+)\s+(?:passed|failed|skipped|todo)\b`)
	hurlClosing       = regexp.MustCompile(`\bExecuted files:\s*\d+`)
	suiteFailedTally  = regexp.MustCompile(`\b[1-9]\d*\s+failed\b`)
)

// SummarizeSuite reads a Playwright, Vitest, or Hurl summary from complete runner output.
// A Playwright summary can be present even when the process stopped early.
func SummarizeSuite(output string) *SuiteSummary {
	var announced *int
	if starts := suiteAnnounced.FindAllStringSubmatch(output, -1); len(starts) != 0 {
		count, err := strconv.Atoi(starts[len(starts)-1][1])
		if err != nil {
			return nil
		}
		announced = &count
	}
	statuses := suiteClosing.FindAllStringSubmatch(output, -1)
	if len(statuses) == 0 {
		for _, line := range suiteRestore.FindAllStringSubmatch(output, -1) {
			statuses = append(statuses, suiteInlineStatus.FindAllStringSubmatch(line[1], -1)...)
		}
	}
	if len(statuses) > 0 {
		accounted, ok := countSuiteStatuses(statuses)
		if !ok {
			return nil
		}
		return &SuiteSummary{announced, accounted, announced == nil || accounted >= *announced}
	}
	if summaries := vitestClosing.FindAllStringSubmatch(output, -1); len(summaries) != 0 {
		summary := summaries[len(summaries)-1]
		total, err := strconv.Atoi(summary[2])
		accounted, ok := countSuiteStatuses(vitestStatus.FindAllStringSubmatch(summary[1], -1))
		if err != nil || !ok {
			return nil
		}
		return &SuiteSummary{&total, accounted, accounted >= total}
	}
	if hurlClosing.MatchString(output) {
		return &SuiteSummary{Finished: true}
	}
	return nil
}

func countSuiteStatuses(statuses [][]string) (int, bool) {
	var total int
	for _, status := range statuses {
		count, err := strconv.Atoi(status[1])
		if err != nil || count > math.MaxInt-total {
			return 0, false
		}
		total += count
	}
	return total, true
}

// SuiteTally reports whether the runner printed a closing summary.
func SuiteTally(output string) bool { return SummarizeSuite(output) != nil }

// SuiteRunExitCode returns the code of a finished suite when the output supports it.
// Pipeline filters and a failed tally make an otherwise successful exit ambiguous.
func SuiteRunExitCode(exitCode *int, output string, piped bool) *int {
	if piped || exitCode != nil && *exitCode == 0 && suiteFailedTally.MatchString(output) {
		return nil
	}
	return exitCode
}
