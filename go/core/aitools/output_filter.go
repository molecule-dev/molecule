package aitools

import (
	"regexp"
	"strings"
)

var outputOnlyFilterPrograms = map[string]bool{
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

var cuttingFilterPrograms = map[string]bool{
	"awk":  true,
	"cut":  true,
	"grep": true,
	"head": true,
	"sed":  true,
	"tail": true,
}

var (
	filterCmdSubRE      = regexp.MustCompile(`\$\(|` + "`" + `|[<>]\(`)
	filterSingleQuoteRE = regexp.MustCompile(`^'[^']*'$`)
	filterVarExpandRE   = regexp.MustCompile(`\$[A-Za-z0-9_('"{?$!#*@-]`)
	filterSedInPlaceRE  = regexp.MustCompile(`^(?:--in-place\b|-[A-Za-z]*i)`)
	filterAwkAllowedRE  = regexp.MustCompile(`^(?:-[Fv]|--(?:field-separator|assign)(?:=|$)|--$)`)
	filterExternalOptRE = regexp.MustCompile(`^(?:-[fEiIl]|--(?:file|include|load))(?:=|$|[^-])`)
	filterAwkSedWriteRE = regexp.MustCompile(`\bsystem\s*\(|>|\bw\s+\S`)
	filterAwkPipeAtRE   = regexp.MustCompile(`\||@`)
	filterSedWriteCmdRE = regexp.MustCompile(`[ewW]`)
)

// isOutputRedirectArg matches /^(?:\d*|&)>>?(?!&)/ without RE2 lookahead.
func isOutputRedirectArg(arg string) bool {
	i := 0
	if strings.HasPrefix(arg, "&") {
		i = 1
	} else {
		for i < len(arg) && arg[i] >= '0' && arg[i] <= '9' {
			i++
		}
	}
	if i >= len(arg) || arg[i] != '>' {
		return false
	}
	i++
	if i < len(arg) && arg[i] == '>' {
		i++
	}
	if i < len(arg) && arg[i] == '&' {
		return false
	}
	return true
}

// IsOutputOnlyFilter reports whether dropping a pipeline stage can only change what is
// printed (no file redirects, command substitutions, expansions, in-place edits, or writes).
func IsOutputOnlyFilter(segment CommandSegment) bool {
	if !outputOnlyFilterPrograms[segment.Program] {
		return false
	}
	for _, arg := range segment.Args {
		if isOutputRedirectArg(arg) {
			return false
		}
		if filterCmdSubRE.MatchString(arg) {
			return false
		}
		if !filterSingleQuoteRE.MatchString(arg) {
			word := strings.TrimSuffix(arg, `"`)
			if filterVarExpandRE.MatchString(word) || strings.Contains(word, "$[") {
				return false
			}
		}
	}
	if segment.Program == "sed" {
		for _, arg := range segment.Args {
			if filterSedInPlaceRE.MatchString(arg) {
				return false
			}
		}
	}
	if segment.Program == "awk" || segment.Program == "sed" {
		if segment.Program == "awk" {
			for _, arg := range segment.Args {
				if strings.HasPrefix(arg, "-") && !filterAwkAllowedRE.MatchString(arg) {
					return false
				}
			}
		}
		for _, arg := range segment.Args {
			if filterExternalOptRE.MatchString(arg) {
				return false
			}
		}
		unquoted := make([]string, len(segment.Args))
		for i, arg := range segment.Args {
			a := arg
			if len(a) > 0 && (a[0] == '\'' || a[0] == '"') {
				a = a[1:]
			}
			if len(a) > 0 && (a[len(a)-1] == '\'' || a[len(a)-1] == '"') {
				a = a[:len(a)-1]
			}
			unquoted[i] = a
		}
		program := strings.Join(unquoted, " ")
		if filterAwkSedWriteRE.MatchString(program) {
			return false
		}
		if segment.Program == "awk" && filterAwkPipeAtRE.MatchString(program) {
			return false
		}
		if segment.Program == "sed" && filterSedWriteCmdRE.MatchString(program) {
			return false
		}
	}
	return true
}

// RunnerOutputFilter describes a cutting filter chain after a runner and the unfiltered command.
type RunnerOutputFilter struct {
	Stage   string `json:"stage"`
	Pipe    string `json:"pipe"`
	Command string `json:"command"`
}

// OutputFilterAfterRunner finds a trailing chain of cutting output-only filters after
// the given 1-based runner occurrence in command, returning nil when none applies.
func OutputFilterAfterRunner(command string, runs func(CommandSegment) bool, occurrence ...int) *RunnerOutputFilter {
	if strings.TrimSpace(command) == "" || runs == nil {
		return nil
	}
	occ := 1
	if len(occurrence) > 0 {
		occ = occurrence[0]
	}
	if occ < 1 {
		return nil
	}
	entries := LocatedCommandSegments(command)
	var runners []int
	for idx, entry := range entries {
		if entry.Segment != nil && runs(*entry.Segment) {
			runners = append(runners, idx)
		}
	}
	if occ-1 >= len(runners) {
		return nil
	}
	runnerAt := runners[occ-1]
	runner := entries[runnerAt]
	if runner.End == nil {
		return nil
	}
	var chain []LocatedCommandSegment
	for idx := runnerAt + 1; idx < len(entries); idx++ {
		entry := entries[idx]
		if strings.TrimSpace(entry.Separator) != "|" {
			break
		}
		if entry.Segment == nil || !cuttingFilterPrograms[entry.Segment.Program] || !IsOutputOnlyFilter(*entry.Segment) {
			break
		}
		chain = append(chain, entry)
		if strings.TrimSpace(entry.Terminator) != "|" {
			break
		}
	}
	if len(chain) == 0 {
		return nil
	}
	first := chain[0]
	last := chain[len(chain)-1]
	if strings.TrimSpace(last.Terminator) == "|" {
		return nil
	}
	if first.Start == nil || last.End == nil {
		return nil
	}
	stage := command[*first.Start:*last.End]
	return &RunnerOutputFilter{
		Stage:   stage,
		Pipe:    "| " + stage,
		Command: command[:*runner.End] + command[*last.End:],
	}
}
