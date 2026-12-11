package aitools

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var pipefailShells = map[string]bool{
	"ash":  true,
	"bash": true,
	"dash": true,
	"ksh":  true,
	"sh":   true,
	"zsh":  true,
}

var pipelineOutputOnlyFilters = map[string]bool{
	"awk":    true,
	"cat":    true,
	"column": true,
	"cut":    true,
	"egrep":  true,
	"fgrep":  true,
	"fmt":    true,
	"fold":   true,
	"grep":   true,
	"head":   true,
	"jq":     true,
	"nl":     true,
	"rg":     true,
	"sed":    true,
	"sort":   true,
	"tail":   true,
	"tr":     true,
	"uniq":   true,
	"wc":     true,
}

type pipelineChecker struct {
	name     string
	runs     func(program, text string) bool
	failures func(output string) int
	label    func(count int) string
}

var (
	pipelineFailedTallyRE  = regexp.MustCompile(`\b(\d+) failed\b`)
	pipelineTSCErrorsRE    = regexp.MustCompile(`\berror TS\d+`)
	pipelineTSCFoundRE     = regexp.MustCompile(`\bFound (\d+) errors?`)
	pipelineESLintProbsRE  = regexp.MustCompile(`✖\s*(\d+)\s+problems?`)
	pipelinePlaywrightTest = regexp.MustCompile(`^playwright\s+test\b`)
)

func pipelinePlural(count int, one, many string) string {
	if count == 1 {
		return fmt.Sprintf("%d %s", count, one)
	}
	return fmt.Sprintf("%d %s", count, many)
}

func pipelineFailedTally(output string) int {
	tallies := pipelineFailedTallyRE.FindAllStringSubmatch(output, -1)
	if len(tallies) == 0 {
		return 0
	}
	n, _ := strconv.Atoi(tallies[len(tallies)-1][1])
	return n
}

var pipelineCheckers = []pipelineChecker{
	{
		name: "tsc",
		runs: func(program, _ string) bool { return program == "tsc" || program == "vue-tsc" },
		failures: func(output string) int {
			if matches := pipelineTSCErrorsRE.FindAllString(output, -1); len(matches) > 0 {
				return len(matches)
			}
			if found := pipelineTSCFoundRE.FindStringSubmatch(output); found != nil {
				n, _ := strconv.Atoi(found[1])
				return n
			}
			return 0
		},
		label: func(count int) string { return pipelinePlural(count, "type error", "type errors") },
	},
	{
		name: "eslint",
		runs: func(program, _ string) bool { return program == "eslint" },
		failures: func(output string) int {
			if found := pipelineESLintProbsRE.FindStringSubmatch(output); found != nil {
				n, _ := strconv.Atoi(found[1])
				return n
			}
			return 0
		},
		label: func(count int) string { return pipelinePlural(count, "lint problem", "lint problems") },
	},
	{
		name:     "vitest",
		runs:     func(program, _ string) bool { return program == "vitest" },
		failures: pipelineFailedTally,
		label:    func(count int) string { return pipelinePlural(count, "failing test", "failing tests") },
	},
	{
		name:     "playwright",
		runs:     func(_, text string) bool { return pipelinePlaywrightTest.MatchString(text) },
		failures: pipelineFailedTally,
		label:    func(count int) string { return pipelinePlural(count, "failing test", "failing tests") },
	},
}

func guardedByPipefail(segments []CommandSegment) bool {
	for _, seg := range segments {
		if (seg.Program == "set" || pipefailShells[seg.Program]) && slices.Contains(seg.Args, "pipefail") {
			return true
		}
	}
	return false
}

// PipelineExitCodeNote returns a one-sentence explanation when the shell exit code
// belongs to a pipeline's last stage rather than the checker that printed output.
func PipelineExitCodeNote(command string, exitCode int, output string) string {
	var running []LocatedCommandSegment
	for _, entry := range LocatedCommandSegments(command) {
		if entry.Segment != nil {
			running = append(running, entry)
		}
	}
	if len(running) < 2 {
		return ""
	}
	hasPipe := false
	for _, entry := range running {
		if strings.TrimSpace(entry.Separator) == "|" {
			hasPipe = true
			break
		}
	}
	if !hasPipe {
		return ""
	}
	segments := make([]CommandSegment, len(running))
	for i, entry := range running {
		segments[i] = *entry.Segment
	}
	if guardedByPipefail(segments) {
		return ""
	}
	checkerAt := -1
	var matchedChecker *pipelineChecker
	for i := len(segments) - 1; i >= 0; i-- {
		seg := segments[i]
		for j := range pipelineCheckers {
			if pipelineCheckers[j].runs(seg.Program, seg.Text) {
				checkerAt = i
				matchedChecker = &pipelineCheckers[j]
				break
			}
		}
		if checkerAt >= 0 {
			break
		}
	}
	if checkerAt < 0 || matchedChecker == nil {
		return ""
	}
	if checkerAt+1 >= len(running) || strings.TrimSpace(running[checkerAt+1].Separator) != "|" {
		return ""
	}
	last := segments[len(segments)-1]
	failures := matchedChecker.failures(output)
	if exitCode == 0 && failures > 0 {
		return fmt.Sprintf("the exit code 0 is the last stage's (%s), not %s's — the output carries %s",
			last.Program, matchedChecker.name, matchedChecker.label(failures))
	}
	if exitCode != 0 && failures == 0 && pipelineOutputOnlyFilters[last.Program] {
		return fmt.Sprintf("the exit code %d is the last stage's (%s), not %s's — the checker printed no errors",
			exitCode, last.Program, matchedChecker.name)
	}
	return ""
}
