package aitools

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// CommandSegment represents one statement or pipeline stage of a shell command.
type CommandSegment struct {
	Program        string   `json:"program"`
	Args           []string `json:"args"`
	Text           string   `json:"text"`
	TimeoutSeconds *float64 `json:"timeoutSeconds"`
	Repeated       bool     `json:"repeated,omitempty"`
}

// ExecutedCommand represents one command a shell command executes at any depth.
type ExecutedCommand struct {
	Program string   `json:"program"`
	Args    []string `json:"args"`
	Text    string   `json:"text"`
}

// LocatedCommandSegment represents one statement with its source offsets and env bindings.
type LocatedCommandSegment struct {
	ShellScope        []string        `json:"shellScope,omitempty"`
	Segment           *CommandSegment `json:"segment"`
	Assignments       []string        `json:"assignments"`
	SourceAssignments []string        `json:"sourceAssignments,omitempty"`
	Start             *int            `json:"start"`
	AssignmentOffset  *int            `json:"assignmentOffset"`
	End               *int            `json:"end"`
	ProgramOffset     *int            `json:"programOffset"`
	Separator         string          `json:"separator"`
	Terminator        string          `json:"terminator"`
	RedirectTarget    *string         `json:"redirectTarget"`
}

// StatementBoundaryResult describes where a statement's own text ends and whether it leaves a group open.
type StatementBoundaryResult struct {
	TextEnd         int  `json:"textEnd"`
	LeavesGroupOpen bool `json:"leavesGroupOpen"`
}

type shellWordSpan struct {
	text  string
	start int
}

func isASCIIWhitespace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\v' || b == '\f'
}

func isShellGroupingByte(b byte) bool {
	return b == '(' || b == ')' || b == '{' || b == '}'
}

func isShellGroupingWord(s string) bool {
	return len(s) == 1 && isShellGroupingByte(s[0])
}

func cpSingleQuotedEnd(text string, at int) int {
	closeIdx := strings.IndexByte(text[at+1:], '\'')
	if closeIdx < 0 {
		return len(text)
	}
	return at + 1 + closeIdx + 1
}

func cpBacktickEnd(text string, at int) int {
	i := at + 1
	for i < len(text) {
		if text[i] == '\\' {
			i += 2
			continue
		}
		if text[i] == '`' {
			return i + 1
		}
		i++
	}
	return len(text)
}

func cpDoubleQuotedEnd(text string, at int) int {
	i := at + 1
	for i < len(text) {
		ch := text[i]
		if ch == '\\' {
			i += 2
			continue
		}
		if ch == '"' {
			return i + 1
		}
		if ch == '`' {
			i = cpBacktickEnd(text, i)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '(' {
			i = cpSubstitutionEnd(text, i+2)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '{' {
			i = cpParameterEnd(text, i+2)
			continue
		}
		i++
	}
	return len(text)
}

func cpSubstitutionEnd(text string, at int) int {
	depth := 1
	i := at
	for i < len(text) {
		ch := text[i]
		if ch == '#' && cpCommentStartsAt(text, i) {
			nl := strings.IndexByte(text[i:], '\n')
			if nl < 0 {
				return len(text)
			}
			i += nl
			continue
		}
		if ch == '\\' {
			i += 2
			continue
		}
		if ch == '\'' {
			i = cpSingleQuotedEnd(text, i)
			continue
		}
		if ch == '"' {
			i = cpDoubleQuotedEnd(text, i)
			continue
		}
		if ch == '`' {
			i = cpBacktickEnd(text, i)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '(' {
			i = cpSubstitutionEnd(text, i+2)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '{' {
			i = cpParameterEnd(text, i+2)
			continue
		}
		if ch == '(' {
			depth++
		} else if ch == ')' {
			depth--
			if depth == 0 {
				return i + 1
			}
		}
		i++
	}
	return len(text)
}

func cpParameterEnd(text string, at int) int {
	depth := 1
	i := at
	for i < len(text) {
		ch := text[i]
		if ch == '\\' {
			i += 2
			continue
		}
		if ch == '\'' {
			i = cpSingleQuotedEnd(text, i)
			continue
		}
		if ch == '"' {
			i = cpDoubleQuotedEnd(text, i)
			continue
		}
		if ch == '`' {
			i = cpBacktickEnd(text, i)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '(' {
			i = cpSubstitutionEnd(text, i+2)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '{' {
			depth++
			i += 2
			continue
		}
		if ch == '}' {
			depth--
			if depth == 0 {
				return i + 1
			}
		}
		i++
	}
	return len(text)
}

func cpShellWordEnd(text string, at int) int {
	i := at
	for i < len(text) {
		ch := text[i]
		if isASCIIWhitespace(ch) || isShellGroupingByte(ch) {
			break
		}
		if ch == '\\' {
			if i+1 < len(text) && text[i+1] == '\n' {
				break
			}
			i += 2
			continue
		}
		if ch == '\'' {
			i = cpSingleQuotedEnd(text, i)
			continue
		}
		if ch == '"' {
			i = cpDoubleQuotedEnd(text, i)
			continue
		}
		if ch == '`' {
			i = cpBacktickEnd(text, i)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '(' {
			i = cpSubstitutionEnd(text, i+2)
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '{' {
			i = cpParameterEnd(text, i+2)
			continue
		}
		if (ch == '<' || ch == '>') && i+1 < len(text) && text[i+1] == '(' {
			i = cpSubstitutionEnd(text, i+2)
			continue
		}
		i++
	}
	return i
}

func cpShellWordSpans(text string) []shellWordSpan {
	var words []shellWordSpan
	i := 0
	for i < len(text) {
		ch := text[i]
		if ch == '\\' && i+1 < len(text) && text[i+1] == '\n' {
			i += 2
			continue
		}
		if isASCIIWhitespace(ch) {
			i++
			continue
		}
		if isShellGroupingByte(ch) {
			words = append(words, shellWordSpan{text: text[i : i+1], start: i})
			i++
			continue
		}
		end := cpShellWordEnd(text, i)
		words = append(words, shellWordSpan{text: text[i:end], start: i})
		i = end
	}
	return words
}

func cpSegmentWordSpans(text string) []shellWordSpan {
	all := cpShellWordSpans(text)
	words := make([]shellWordSpan, 0, len(all))
	for _, w := range all {
		if !isShellGroupingWord(w.text) {
			words = append(words, w)
		}
	}
	if len(words) > 0 {
		first := words[0]
		bare := strings.TrimLeft(first.text, "({")
		if bare == "" {
			words = words[1:]
		} else if bare != first.text {
			words[0] = shellWordSpan{text: bare, start: first.start + (len(first.text) - len(bare))}
		}
	}
	return words
}

func cpSegmentWords(text string) []string {
	spans := cpSegmentWordSpans(text)
	out := make([]string, len(spans))
	for i, s := range spans {
		out[i] = s.text
	}
	return out
}

var (
	cpRedirectWordRE     = regexp.MustCompile(`^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)(?:&?\d+|-|[^\s;&|()<>]*)?$`)
	cpRedirectOperatorRE = regexp.MustCompile(`^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)$`)
	cpPlaywrightCLIRE    = regexp.MustCompile(`(?:^|/)node_modules/(?:\.bin/playwright|(?:playwright|@playwright/test)/cli\.(?:js|mjs|cjs))$`)
	cpEnvAssignmentRE    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	cpDurationRE         = regexp.MustCompile(`^(\d+(?:\.\d+)?)([smhd]?)$`)
	cpShellCFlagRE       = regexp.MustCompile(`^-[A-Za-z]*c[A-Za-z]*$`)
	cpDigitsRE           = regexp.MustCompile(`^\d+$`)
	cpCaseWordRE         = regexp.MustCompile(`(?:^|\s)case\s`)
	cpRedirectTargetCore = regexp.MustCompile(`(?:&>|1?>>?)\s*('[^']*'|"[^"]*"|[^\s;&|]+)`)
)

const (
	cpMaxNesting  = 3
	cpMaxWrappers = 32
)

var cpCompoundOpeners = map[string]bool{
	"if": true, "then": true, "else": true, "elif": true, "while": true, "until": true, "do": true,
}

var cpLoopOpeners = map[string]bool{
	"for": true, "select": true, "while": true, "until": true,
}

func cpLoopsOpened(words []string) int {
	opened := 0
	for _, word := range words {
		if cpLoopOpeners[word] {
			opened++
			if word == "for" || word == "select" {
				break
			}
			continue
		}
		if word != "!" && !cpCompoundOpeners[word] {
			break
		}
	}
	return opened
}

var cpLaunchers = map[string]bool{
	"command": true, "doas": true, "env": true, "exec": true,
	"ionice": true, "nice": true, "nohup": true, "setsid": true,
	"stdbuf": true, "sudo": true, "time": true, "timeout": true,
}

var cpShells = map[string]bool{
	"ash": true, "bash": true, "dash": true, "ksh": true, "sh": true, "zsh": true,
}

var cpNodeValueFlags = map[string]bool{
	"-e": true, "--eval": true, "-p": true, "--print": true,
	"-r": true, "--require": true, "--import": true,
	"--loader": true, "--experimental-loader": true,
	"--input-type": true, "--conditions": true, "--title": true,
}

var cpPackageRunners = map[string]bool{"bunx": true, "npx": true, "pnpx": true}
var cpPackageRunnerHeads = map[string]bool{"bun": true, "npm": true, "pnpm": true, "yarn": true}
var cpPackageRunnerSubcommands = map[string]bool{"dlx": true, "exec": true, "x": true}

var cpNPMValueFlags = []string{
	"-c", "--call", "-p", "--package", "-w", "--workspace",
	"--prefix", "--registry", "--cache", "--userconfig", "--globalconfig",
	"--loglevel", "--logs-dir", "--script-shell", "--shell", "--tag", "--otp",
	"--scope", "--location", "--user-agent", "--which", "--viewer",
	"--proxy", "--https-proxy", "--cert", "--key", "--ca", "--cafile",
	"--editor", "--message", "--node-options", "--save-prefix", "--preid",
	"--access", "--also", "--audit-level", "--auth-type", "--before", "--browser",
	"--cidr", "--cpu", "--depth", "--expect-result-count", "--expect-results",
	"--install-strategy", "--libc", "--local-address", "--lockfile-version",
	"--only", "--os", "--pack-destination", "--provenance-file",
	"--replace-registry-host", "--sbom-format", "--sbom-type",
	"--searchexclude", "--searchopts", "--tag-version-prefix",
}

var cpPnpmDlxValueFlags = []string{"--allow-build", "--package", "--reporter"}

var cpPackageRunnerValueFlags = map[string][]string{
	"npx":       cpNPMValueFlags,
	"npm exec":  cpNPMValueFlags,
	"npm x":     cpNPMValueFlags,
	"bunx":      {"-p", "--package"},
	"bun x":     {"-p", "--package"},
	"pnpx":      cpPnpmDlxValueFlags,
	"pnpm dlx":  cpPnpmDlxValueFlags,
	"pnpm x":    cpPnpmDlxValueFlags,
	"pnpm exec": {"-C", "--dir", "--loglevel", "--resume-from", "--reporter", "--filter", "--filter-prod", "--changed-files-ignore-pattern", "--workspace-concurrency", "--prefix"},
	"yarn dlx":  {"-p", "--package"},
	"yarn exec": {},
	"yarn x":    {},
}

var cpPackageRunnerCallFlags = map[string][]string{
	"npx":      {"-c", "--call"},
	"npm exec": {"-c", "--call"},
	"npm x":    {"-c", "--call"},
}

var cpWrapperValueFlags = map[string][]string{
	"env":     {"-S", "--split-string", "-u", "--unset", "-C", "--chdir"},
	"ionice":  {"-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"},
	"nice":    {"-n", "--adjustment"},
	"stdbuf":  {"-e", "-i", "-o"},
	"sudo":    {"-C", "--chdir", "-g", "--group", "-p", "--prompt", "-r", "--role", "-t", "--type", "-u", "--user", "-U", "--other-user"},
	"time":    {"-f", "--format", "-o", "--output"},
	"timeout": {"-k", "--kill-after", "-s", "--signal"},
}

var cpDurationUnits = map[string]float64{"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}

// DurationSeconds parses a `timeout` duration word (`280`, `20s`, `1m`, `1.5h`) to seconds.
func DurationSeconds(word string) (float64, bool) {
	m := cpDurationRE.FindStringSubmatch(word)
	if m == nil {
		return 0, false
	}
	num, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, false
	}
	scale := cpDurationUnits[m[2]]
	secs := num * scale
	if math.IsNaN(secs) || math.IsInf(secs, 0) {
		return 0, false
	}
	return secs, true
}

func cpUnquoted(word string) string {
	s := word
	if len(s) > 0 && (s[0] == '\'' || s[0] == '"') {
		s = s[1:]
	}
	if len(s) > 0 && (s[len(s)-1] == '\'' || s[len(s)-1] == '"') {
		s = s[:len(s)-1]
	}
	return s
}

func cpUnquotedWord(word string) string {
	if len(word) >= 2 && ((word[0] == '\'' && word[len(word)-1] == '\'') || (word[0] == '"' && word[len(word)-1] == '"')) {
		return word[1 : len(word)-1]
	}
	return word
}

func cpProgramName(word string) string {
	bare := cpUnquoted(word)
	if strings.HasPrefix(bare, "@") {
		return bare
	}
	if idx := strings.LastIndexByte(bare, '/'); idx >= 0 {
		return bare[idx+1:]
	}
	return bare
}

func cpNodeScriptRunner(word string) string {
	if cpPlaywrightCLIRE.MatchString(cpUnquoted(word)) {
		return "playwright"
	}
	return ""
}

func cpNodeScriptIndex(words []string, from int) int {
	at := from
	for guard := 0; guard < cpMaxWrappers && at < len(words); guard++ {
		word := words[at]
		if !strings.HasPrefix(word, "-") {
			return at
		}
		flag := cpUnquoted(word)
		if flag == "--" {
			if at+1 < len(words) {
				return at + 1
			}
			return -1
		}
		if strings.Contains(flag, "=") || !cpNodeValueFlags[flag] {
			at++
		} else {
			at += 2
		}
	}
	return -1
}

func cpFlagWords(words []string, from int, wrapper string) int {
	withValue := cpWrapperValueFlags[wrapper]
	count := 0
	for from+count < len(words) && strings.HasPrefix(words[from+count], "-") {
		flag := words[from+count]
		if !strings.Contains(flag, "=") && slices.Contains(withValue, flag) {
			count += 2
		} else {
			count++
		}
	}
	return count
}

func cpPackageRunnerOptions(words []string, from int, key string) (int, *string) {
	withValue := cpPackageRunnerValueFlags[key]
	callFlags := cpPackageRunnerCallFlags[key]
	count := 0
	for from+count < len(words) {
		word := words[from+count]
		if !strings.HasPrefix(word, "-") {
			break
		}
		if word == "--" {
			return count + 1, nil
		}
		flag := cpUnquoted(word)
		if strings.Contains(word, "=") {
			count++
			continue
		}
		if slices.Contains(callFlags, flag) {
			if from+count+1 < len(words) {
				v := cpUnquoted(words[from+count+1])
				return count + 2, &v
			}
			return count + 2, nil
		}
		if slices.Contains(withValue, flag) {
			count += 2
		} else {
			count++
		}
	}
	return count, nil
}

func cpNestedCommand(words []string, from int) *string {
	for i := from; i < len(words); i++ {
		word := words[i]
		if !strings.HasPrefix(word, "-") {
			return nil
		}
		if cpShellCFlagRE.MatchString(word) || word == "--command" {
			if i+1 < len(words) {
				v := cpUnquoted(words[i+1])
				return &v
			}
			return nil
		}
	}
	return nil
}

type cpCommandStartResult struct {
	at             int
	nested         *string
	timeoutSeconds *float64
	program        string
	bound          []string
	envInsert      *int
	envReset       bool
}

func cpCommandStart(words []string) cpCommandStartResult {
	at := 0
	var timeoutSeconds *float64
	var bound []string
	var envInsert *int
	envReset := false
	for guard := 0; guard < cpMaxWrappers && at < len(words); guard++ {
		word := words[at]
		if cpEnvAssignmentRE.MatchString(word) {
			bound = append(bound, word)
			at++
			if envInsert != nil {
				v := at
				envInsert = &v
			}
			continue
		}
		name := cpProgramName(word)
		if name == "!" || (word == name && cpCompoundOpeners[name] && len(bound) == 0) {
			at++
			v := at
			envInsert = &v
			continue
		}
		if cpShells[name] {
			nested := cpNestedCommand(words, at+1)
			if nested != nil {
				return cpCommandStartResult{at: at, nested: nested, timeoutSeconds: timeoutSeconds, bound: bound, envInsert: envInsert, envReset: envReset}
			}
			at += 1 + cpFlagWords(words, at+1, name)
			continue
		}
		if cpPackageRunners[name] {
			cnt, nested := cpPackageRunnerOptions(words, at+1, name)
			if nested != nil {
				return cpCommandStartResult{at: at, nested: nested, timeoutSeconds: timeoutSeconds, bound: bound, envInsert: envInsert, envReset: envReset}
			}
			at += 1 + cnt
			continue
		}
		if cpPackageRunnerHeads[name] && at+1 < len(words) && cpPackageRunnerSubcommands[cpUnquoted(words[at+1])] {
			sub := cpUnquoted(words[at+1])
			cnt, nested := cpPackageRunnerOptions(words, at+2, name+" "+sub)
			if nested != nil {
				return cpCommandStartResult{at: at, nested: nested, timeoutSeconds: timeoutSeconds, bound: bound, envInsert: envInsert, envReset: envReset}
			}
			at += 2 + cnt
			continue
		}
		if name == "yarn" && at+1 < len(words) && cpUnquoted(words[at+1]) == "playwright" {
			at++
			continue
		}
		if name == "node" {
			scriptIdx := cpNodeScriptIndex(words, at+1)
			runner := ""
			if scriptIdx >= 0 && scriptIdx < len(words) {
				runner = cpNodeScriptRunner(words[scriptIdx])
			}
			if runner == "" {
				return cpCommandStartResult{at: at, timeoutSeconds: timeoutSeconds, bound: bound, envInsert: envInsert, envReset: envReset}
			}
			return cpCommandStartResult{at: scriptIdx, timeoutSeconds: timeoutSeconds, program: runner, bound: bound, envInsert: envInsert, envReset: envReset}
		}
		if !cpLaunchers[name] {
			return cpCommandStartResult{at: at, timeoutSeconds: timeoutSeconds, bound: bound, envInsert: envInsert, envReset: envReset}
		}
		from := at
		at += 1 + cpFlagWords(words, at+1, name)
		if name == "env" {
			v := at
			envInsert = &v
			endSlice := min(at, len(words))
			for _, flag := range words[from+1 : endSlice] {
				if flag == "-i" || flag == "--ignore-environment" {
					envReset = true
					break
				}
			}
		}
		if envReset {
			bound = nil
		}
		if name == "timeout" && at < len(words) {
			if secs, ok := DurationSeconds(words[at]); ok {
				s := secs
				timeoutSeconds = &s
				at++
			}
		}
	}
	return cpCommandStartResult{at: at, timeoutSeconds: timeoutSeconds, bound: bound, envInsert: envInsert, envReset: envReset}
}

func cpEscapedAt(command string, at int) bool {
	slashes := 0
	for at > 0 && command[at-1] == '\\' {
		at--
		slashes++
	}
	return slashes%2 == 1
}

func cpCommentStartsAt(command string, at int) bool {
	if at < 0 || at >= len(command) || command[at] != '#' {
		return false
	}
	before := at - 1
	for before >= 0 && command[before] == '\n' && cpEscapedAt(command, before) {
		before -= 2
	}
	if before < 0 {
		return true
	}
	ch := command[before]
	switch ch {
	case ' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>':
		return !cpEscapedAt(command, before)
	}
	return false
}

func cpBlankHeredocBodies(command string) string {
	if !strings.Contains(command, "<<") {
		return command
	}
	buf := []byte(command)
	blank := func(from, to int) {
		if to > len(buf) {
			to = len(buf)
		}
		for i := from; i < to; i++ {
			if buf[i] != '\n' {
				buf[i] = ' '
			}
		}
	}
	type opener struct {
		delimiter string
		stripTabs bool
	}
	lineStart := 0
	for lineStart < len(command) {
		nlRel := strings.IndexByte(command[lineStart:], '\n')
		lineEndRaw := -1
		lineEnd := len(command)
		if nlRel >= 0 {
			lineEndRaw = lineStart + nlRel
			lineEnd = lineEndRaw
		}
		var openers []opener
		var quote byte
		for i := lineStart; i < lineEnd; i++ {
			ch := command[i]
			if ch == '\\' && quote != '\'' {
				i++
				continue
			}
			if quote != 0 {
				if ch == quote {
					quote = 0
				}
				continue
			}
			if ch == '"' || ch == '\'' {
				quote = ch
				continue
			}
			if cpCommentStartsAt(command, i) {
				break
			}
			if ch != '<' || i+1 >= lineEnd || command[i+1] != '<' {
				continue
			}
			if i+2 < lineEnd && command[i+2] == '<' {
				i += 2
				continue
			}
			at := i + 2
			stripTabs := at < lineEnd && command[at] == '-'
			if stripTabs {
				at++
			}
			for at < lineEnd && (command[at] == ' ' || command[at] == '\t') {
				at++
			}
			var delim string
			if at < lineEnd && (command[at] == '"' || command[at] == '\'') {
				q := command[at]
				closeRel := strings.IndexByte(command[at+1:lineEnd], q)
				wordEnd := lineEnd
				if closeRel >= 0 {
					wordEnd = at + 1 + closeRel
				}
				delim = command[at+1 : wordEnd]
				at = wordEnd + 1
			} else {
				wordEnd := at
				for wordEnd < lineEnd && !isASCIIWhitespace(command[wordEnd]) {
					wordEnd++
				}
				delim = command[at:wordEnd]
				at = wordEnd
			}
			if delim != "" {
				openers = append(openers, opener{delimiter: delim, stripTabs: stripTabs})
			}
			i = at - 1
		}
		if len(openers) == 0 {
			if lineEndRaw < 0 {
				break
			}
			lineStart = lineEnd + 1
			continue
		}
		cursor := len(command)
		if lineEndRaw >= 0 {
			cursor = lineEnd + 1
		}
		for _, hd := range openers {
			bodyEnd := len(command)
			after := len(command)
			from := cursor
			for from < len(command) {
				rel := strings.IndexByte(command[from:], '\n')
				nl := -1
				endLine := len(command)
				if rel >= 0 {
					nl = from + rel
					endLine = nl
				}
				line := command[from:endLine]
				compared := line
				if hd.stripTabs {
					compared = strings.TrimLeft(line, "\t")
				}
				if compared == hd.delimiter {
					bodyEnd = from
					if nl >= 0 {
						after = nl + 1
					} else {
						after = len(command)
					}
					break
				}
				if nl < 0 {
					break
				}
				from = nl + 1
			}
			blank(cursor, bodyEnd)
			blank(bodyEnd, after)
			cursor = after
		}
		lineStart = cursor
	}
	return string(buf)
}

func cpDoubleQuoteEndRaw(source string, at int) int {
	for j := at + 1; j < len(source); j++ {
		if source[j] == '\\' {
			j++
		} else if source[j] == '"' {
			return j
		}
	}
	return -1
}

func cpArithmeticCommandEnd(source string, at int) int {
	depth := 2
	nested := 0
	for j := at + 2; j < len(source); j++ {
		ch := source[j]
		if ch == '\\' {
			j++
			continue
		}
		if ch == '\'' || ch == '"' {
			closeIdx := -1
			if ch == '\'' {
				if rel := strings.IndexByte(source[j+1:], '\''); rel >= 0 {
					closeIdx = j + 1 + rel
				}
			} else {
				closeIdx = cpDoubleQuoteEndRaw(source, j)
			}
			if closeIdx < 0 {
				return -1
			}
			j = closeIdx
			continue
		}
		if ch == '$' && j+1 < len(source) && (source[j+1] == '(' || source[j+1] == '{') {
			nested++
			j++
			continue
		}
		if nested > 0 {
			if ch == '(' || ch == '{' {
				nested++
			} else if ch == ')' || ch == '}' {
				nested--
			}
			continue
		}
		if ch == '\n' {
			return -1
		}
		if ch == '(' {
			depth++
		} else if ch == ')' {
			depth--
			if depth == 1 {
				if j+1 < len(source) && source[j+1] == ')' {
					return j + 1
				}
				return -1
			}
		}
	}
	return -1
}

type cpSplitPart struct {
	text       string
	start      int
	after      string
	before     string
	depths     []int
	arithmetic bool
}

type cpSpan struct {
	start int
	end   int
}

type cpSplitResult struct {
	parts         []cpSplitPart
	substitutions []cpSpan
	subshells     []cpSpan
}

type cpNesting int

const (
	cpNestSingle cpNesting = iota + 1
	cpNestDouble
	cpNestSub
	cpNestParam
	cpNestTick
)

func cpSplitCommand(command string) cpSplitResult {
	source := cpBlankHeredocBodies(command)
	type rawPart struct {
		text       string
		start      int
		after      string
		depths     []int
		arithmetic bool
	}
	var parts []rawPart
	arithmeticEnd := -1
	arithmetic := false
	var substitutions []cpSpan
	var subshells []cpSpan
	var subshellOpens []int
	var subOpens []int
	var tickOpens []int
	var buffer strings.Builder
	bufferStart := 0
	groupDepth := 0
	var depths []int

	put := func(text string, depth int) {
		for n := 0; n < len(text); n++ {
			depths = append(depths, depth)
		}
		buffer.WriteString(text)
	}
	endPart := func(after string) {
		parts = append(parts, rawPart{
			text:       buffer.String(),
			start:      bufferStart,
			after:      after,
			depths:     depths,
			arithmetic: arithmetic,
		})
		buffer.Reset()
		depths = nil
		arithmetic = false
	}

	var stack []cpNesting
	type caseState struct {
		mode  string // "pattern" or "body"
		depth int
	}
	var cases []caseState

	statementWords := func() []string {
		words := cpSegmentWords(strings.TrimSpace(buffer.String()))
		for len(words) > 0 && (words[0] == "!" || cpCompoundOpeners[words[0]]) {
			words = words[1:]
		}
		return words
	}

	for i := 0; i < len(source); i++ {
		ch := source[i]
		hasNext := i+1 < len(source)
		var next byte
		if hasNext {
			next = source[i+1]
		}
		var top cpNesting
		if len(stack) > 0 {
			top = stack[len(stack)-1]
		}

		if top == cpNestSingle {
			put(source[i:i+1], -1)
			if ch == '\'' {
				stack = stack[:len(stack)-1]
			}
			continue
		}
		if top != cpNestTick && ch == '`' {
			stack = append(stack, cpNestTick)
			tickOpens = append(tickOpens, i+1)
			put("`", -1)
			continue
		}
		if top == cpNestTick {
			if ch == '\\' && hasNext {
				put(source[i:i+2], -1)
				i++
				continue
			}
			if ch == '`' {
				stack = stack[:len(stack)-1]
				if len(tickOpens) > 0 {
					opened := tickOpens[len(tickOpens)-1]
					tickOpens = tickOpens[:len(tickOpens)-1]
					substitutions = append(substitutions, cpSpan{start: opened, end: i})
				}
			}
			put(source[i:i+1], -1)
			continue
		}
		if (top == 0 || top == cpNestSub) && cpCommentStartsAt(source, i) {
			nlRel := strings.IndexByte(source[i:], '\n')
			endIdx := len(source)
			if nlRel >= 0 {
				endIdx = i + nlRel
			}
			put(strings.Repeat(" ", endIdx-i), -1)
			i = endIdx - 1
			continue
		}
		if ch == '$' && hasNext && next == '(' {
			stack = append(stack, cpNestSub)
			subOpens = append(subOpens, i+2)
			put("$(", -1)
			i++
			continue
		}
		if ch == '$' && hasNext && next == '{' {
			stack = append(stack, cpNestParam)
			put("${", -1)
			i++
			continue
		}
		if top == cpNestDouble {
			if ch == '"' {
				stack = stack[:len(stack)-1]
			} else if ch == '\\' && hasNext {
				put(source[i:i+2], -1)
				i++
				continue
			}
			put(source[i:i+1], -1)
			continue
		}
		if ch == '"' {
			stack = append(stack, cpNestDouble)
			put(`"`, -1)
			continue
		}
		if ch == '\'' {
			stack = append(stack, cpNestSingle)
			put("'", -1)
			continue
		}
		if ch == '\\' && hasNext {
			put(source[i:i+2], -1)
			i++
			continue
		}
		if top == cpNestParam {
			if ch == '}' {
				stack = stack[:len(stack)-1]
			}
			put(source[i:i+1], -1)
			continue
		}
		if top == cpNestSub {
			if ch == '(' {
				stack = append(stack, cpNestSub)
				subOpens = append(subOpens, -1)
			} else if ch == ')' {
				stack = stack[:len(stack)-1]
				if len(subOpens) > 0 {
					opened := subOpens[len(subOpens)-1]
					subOpens = subOpens[:len(subOpens)-1]
					if opened >= 0 {
						substitutions = append(substitutions, cpSpan{start: opened, end: i})
					}
				}
			}
			put(source[i:i+1], -1)
			continue
		}
		if i <= arithmeticEnd {
			put(source[i:i+1], -1)
			continue
		}
		if ch == '(' && hasNext && next == '(' && len(statementWords()) == 0 {
			if closeIdx := cpArithmeticCommandEnd(source, i); closeIdx >= 0 {
				arithmeticEnd = closeIdx
				arithmetic = true
				put("(", -1)
				continue
			}
		}

		var openCase *caseState
		if len(cases) > 0 {
			openCase = &cases[len(cases)-1]
		}
		atCase := openCase != nil && openCase.depth == groupDepth
		boundary := isASCIIWhitespace(ch) || ch == ';' || ch == '&' || ch == '|' || ch == ')'
		if atCase && boundary && strings.TrimSpace(buffer.String()) == "esac" {
			cases = cases[:len(cases)-1]
		} else if atCase && openCase.mode == "pattern" {
			if ch == ')' {
				buffer.Reset()
				depths = nil
				bufferStart = i + 1
				openCase.mode = "body"
				continue
			}
			if ch == '(' || ch == '|' {
				put(source[i:i+1], -1)
				continue
			}
		} else if atCase && ch == ';' && hasNext && (next == ';' || next == '&') {
			op := source[i : i+2]
			i++
			if op == ";;" && i+1 < len(source) && source[i+1] == '&' {
				op += "&"
				i++
			}
			endPart(op)
			bufferStart = i + 1
			openCase.mode = "pattern"
			continue
		}
		if isASCIIWhitespace(ch) && cpCaseWordRE.MatchString(buffer.String()+" ") {
			words := statementWords()
			if len(words) == 3 && words[0] == "case" && words[2] == "in" {
				endPart(";")
				bufferStart = i + 1
				cases = append(cases, caseState{mode: "pattern", depth: groupDepth})
				continue
			}
			if ch == '\n' && len(words) == 2 && words[0] == "case" {
				put(" ", groupDepth)
				continue
			}
		}
		if ch == '(' || ch == '{' {
			if ch == '(' {
				subshellOpens = append(subshellOpens, i+1)
			}
			put(source[i:i+1], groupDepth)
			groupDepth++
			continue
		}
		if ch == ')' || ch == '}' {
			if ch == ')' && len(subshellOpens) > 0 {
				s := subshellOpens[len(subshellOpens)-1]
				subshellOpens = subshellOpens[:len(subshellOpens)-1]
				subshells = append(subshells, cpSpan{start: s, end: i})
			}
			if groupDepth > 0 {
				groupDepth--
			}
			put(source[i:i+1], groupDepth)
			continue
		}
		if (ch == '&' && hasNext && next == '&') || (ch == '|' && hasNext && next == '|') {
			endPart(source[i : i+2])
			i++
			bufferStart = i + 1
			continue
		}
		if ch == ';' || ch == '|' || ch == '\n' {
			endPart(source[i : i+1])
			bufferStart = i + 1
			continue
		}
		if ch == '&' && (i == 0 || source[i-1] != '>') && (!hasNext || next != '>') {
			endPart("&")
			bufferStart = i + 1
			continue
		}
		put(source[i:i+1], groupDepth)
	}
	endPart("")

	var out []cpSplitPart
	hasLastAfter := false
	lastAfter := ""
	for _, p := range parts {
		trimmedLeft := strings.TrimLeftFunc(p.text, func(r rune) bool { return r <= 0x7f && isASCIIWhitespace(byte(r)) })
		trimStart := len(p.text) - len(trimmedLeft)
		text := strings.TrimRightFunc(trimmedLeft, func(r rune) bool { return r <= 0x7f && isASCIIWhitespace(byte(r)) })
		if text == "" {
			lastAfter = p.after
			hasLastAfter = true
			continue
		}
		before := ""
		if hasLastAfter {
			before = lastAfter
		}
		out = append(out, cpSplitPart{
			text:       text,
			start:      p.start + trimStart,
			after:      p.after,
			before:     before,
			depths:     p.depths[trimStart:],
			arithmetic: p.arithmetic,
		})
		lastAfter = p.after
		hasLastAfter = true
	}
	for _, s := range subshellOpens {
		subshells = append(subshells, cpSpan{start: s, end: len(source)})
	}
	return cpSplitResult{parts: out, substitutions: substitutions, subshells: subshells}
}

// EndsInBackground reports whether the outer shell's final statement ends with `&`.
func EndsInBackground(command string) bool {
	parts := cpSplitCommand(command).parts
	if len(parts) == 0 {
		return false
	}
	return parts[len(parts)-1].after == "&"
}

func cpHasHeredocOperator(text string) bool {
	for i := 0; i+1 < len(text); i++ {
		if text[i] != '<' || text[i+1] != '<' {
			continue
		}
		if i > 0 && !isASCIIWhitespace(text[i-1]) {
			continue
		}
		if i+2 < len(text) && text[i+2] == '<' {
			continue
		}
		return true
	}
	return false
}

func cpRedirectTargetOf(text string, depths []int, program string, args []string) *string {
	if cpHasHeredocOperator(text) {
		return nil
	}
	if program == "tee" {
		for _, arg := range args {
			if !strings.HasPrefix(arg, "-") {
				v := cpUnquotedWord(arg)
				return &v
			}
		}
		return nil
	}
	var last *string
	for _, idx := range cpRedirectTargetCore.FindAllStringSubmatchIndex(text, -1) {
		start := idx[0]
		if start > 0 {
			prev := text[start-1]
			if (prev >= '0' && prev <= '9') || prev == '&' || prev == '>' {
				continue
			}
		}
		depth := 0
		if start < len(depths) {
			depth = depths[start]
		}
		if depth != 0 {
			continue
		}
		word := cpUnquotedWord(text[idx[2]:idx[3]])
		if word == "/dev/null" || strings.HasPrefix(word, "&") {
			continue
		}
		v := word
		last = &v
	}
	return last
}

func cpLeadingAssignments(text string) ([]string, int) {
	var words []string
	at := 0
	for guard := 0; guard < cpMaxWrappers; guard++ {
		for at < len(text) {
			if text[at] == '\\' && at+1 < len(text) && text[at+1] == '\n' {
				at += 2
				continue
			}
			if !isASCIIWhitespace(text[at]) {
				break
			}
			at++
		}
		if at < len(text) && (text[at] == '(' || text[at] == '{') {
			at++
			continue
		}
		wordEnd := cpShellWordEnd(text, at)
		word := text[at:wordEnd]
		if !cpEnvAssignmentRE.MatchString(word) {
			return words, at
		}
		words = append(words, word)
		at += len(word)
	}
	return words, at
}

func cpWithoutRedirects(words []string) ([]string, []int) {
	var kept []string
	var index []int
	for i := 0; i < len(words); i++ {
		word := words[i]
		if cpRedirectOperatorRE.MatchString(word) {
			i++
			continue
		}
		if cpRedirectWordRE.MatchString(word) {
			continue
		}
		kept = append(kept, word)
		index = append(index, i)
	}
	return kept, index
}

func cpLastLauncherIndex(words []string) int {
	for i := len(words) - 1; i >= 0; i-- {
		if cpLaunchers[cpProgramName(words[i])] {
			return i
		}
	}
	return -1
}

func cpWordOffset(text string, index int) (int, bool) {
	spans := cpSegmentWordSpans(text)
	if index < 0 || index >= len(spans) {
		return 0, false
	}
	return spans[index].start, true
}

func cpDedupeStrings(lists ...[]string) []string {
	seen := make(map[string]bool)
	var out []string
	for _, list := range lists {
		for _, item := range list {
			if !seen[item] {
				seen[item] = true
				out = append(out, item)
			}
		}
	}
	if out == nil {
		return []string{}
	}
	return out
}

func cpLocatedSegmentsOf(command string, depth int) []LocatedCommandSegment {
	if depth > cpMaxNesting {
		return nil
	}
	var out []LocatedCommandSegment
	split := cpSplitCommand(command)
	loops := 0
	for _, part := range split.parts {
		words := cpSegmentWords(part.text)
		start := cpCommandStart(words)
		loops += cpLoopsOpened(words)
		repeated := loops > 0
		if start.at < len(words) && words[start.at] == "done" && start.nested == nil {
			if loops > 0 {
				loops--
			}
		}
		if part.arithmetic {
			continue
		}
		leadingWords, leadingEnd := cpLeadingAssignments(part.text)
		var assignments []string
		if start.envReset {
			assignments = cpDedupeStrings(start.bound)
		} else {
			assignments = cpDedupeStrings(leadingWords, start.bound)
		}

		pStart := part.start
		pEnd := part.start + len(part.text)
		assignOff := part.start + leadingEnd
		if start.envInsert != nil {
			if off, ok := cpWordOffset(part.text, *start.envInsert); ok {
				assignOff = part.start + off
			}
		}
		var progOff *int
		if start.at < len(words) {
			off, _ := cpWordOffset(part.text, start.at)
			v := part.start + off
			progOff = &v
		}
		scopeAt := part.start
		if progOff != nil {
			scopeAt = *progOff
		} else if off, ok := cpWordOffset(part.text, 0); ok {
			scopeAt = part.start + off
		}
		var matchingSubshells []cpSpan
		for _, s := range split.subshells {
			if s.start <= scopeAt && scopeAt < s.end {
				matchingSubshells = append(matchingSubshells, s)
			}
		}
		sort.Slice(matchingSubshells, func(i, j int) bool { return matchingSubshells[i].start < matchingSubshells[j].start })
		var shellScope []string
		for _, s := range matchingSubshells {
			shellScope = append(shellScope, fmt.Sprintf("group:%d", s.start))
		}

		program := ""
		if start.at < len(words) {
			if start.program != "" {
				program = start.program
			} else {
				program = cpProgramName(words[start.at])
			}
		}
		var args []string
		if start.at+1 < len(words) {
			args = append([]string{}, words[start.at+1:]...)
		} else {
			args = []string{}
		}
		redirectTarget := cpRedirectTargetOf(part.text, part.depths, program, args)

		if start.nested != nil {
			inner := cpLocatedSegmentsOf(*start.nested, depth+1)
			for i, entry := range inner {
				var seg *CommandSegment
				if entry.Segment != nil {
					copied := *entry.Segment
					if repeated {
						copied.Repeated = true
					}
					seg = &copied
				}
				nestedScope := make([]string, 0, len(shellScope)+1+len(entry.ShellScope))
				nestedScope = append(nestedScope, shellScope...)
				nestedScope = append(nestedScope, fmt.Sprintf("shell:%d", part.start))
				nestedScope = append(nestedScope, entry.ShellScope...)

				mergedAssign := cpDedupeStrings(assignments, entry.Assignments)
				entrySource := entry.SourceAssignments
				if entrySource == nil {
					entrySource = entry.Assignments
				}
				var srcAssign []string
				if i == 0 {
					srcAssign = append(srcAssign, assignments...)
				}
				srcAssign = append(srcAssign, entrySource...)

				term := entry.Terminator
				if part.after == "&" {
					term = "&"
				}
				redir := entry.RedirectTarget
				if i == 0 && redir == nil {
					redir = redirectTarget
				}
				sep := entry.Separator
				if i == 0 {
					sep = part.before
				}
				out = append(out, LocatedCommandSegment{
					ShellScope:        nestedScope,
					Segment:           seg,
					Assignments:       mergedAssign,
					SourceAssignments: srcAssign,
					Start:             nil,
					AssignmentOffset:  nil,
					End:               nil,
					ProgramOffset:     nil,
					Separator:         sep,
					Terminator:        term,
					RedirectTarget:    redir,
				})
			}
			continue
		}

		if start.at >= len(words) {
			if len(assignments) > 0 {
				s, e, ao := pStart, pEnd, assignOff
				out = append(out, LocatedCommandSegment{
					ShellScope:       shellScope,
					Segment:          nil,
					Assignments:      assignments,
					Start:            &s,
					End:              &e,
					AssignmentOffset: &ao,
					ProgramOffset:    nil,
					Separator:        part.before,
					Terminator:       part.after,
					RedirectTarget:   redirectTarget,
				})
			}
			continue
		}

		textParts := make([]string, 0, 1+len(args))
		textParts = append(textParts, program)
		textParts = append(textParts, args...)
		s, e, ao := pStart, pEnd, assignOff
		out = append(out, LocatedCommandSegment{
			ShellScope: shellScope,
			Segment: &CommandSegment{
				Program:        program,
				Args:           args,
				Text:           strings.Join(textParts, " "),
				TimeoutSeconds: start.timeoutSeconds,
				Repeated:       repeated,
			},
			Assignments:      assignments,
			Start:            &s,
			End:              &e,
			AssignmentOffset: &ao,
			ProgramOffset:    progOff,
			Separator:        part.before,
			Terminator:       part.after,
			RedirectTarget:   redirectTarget,
		})
	}
	return out
}

// CommandSegments returns each statement or pipeline stage that runs a program, in order.
func CommandSegments(command string) []CommandSegment {
	located := cpLocatedSegmentsOf(command, 0)
	var out []CommandSegment
	for _, entry := range located {
		if entry.Segment != nil {
			out = append(out, *entry.Segment)
		}
	}
	return out
}

// LocatedCommandSegments returns every statement (including assignment-only ones) with
// its offsets, bindings, separators, and redirect targets.
func LocatedCommandSegments(command string) []LocatedCommandSegment {
	return cpLocatedSegmentsOf(command, 0)
}

func cpExecutedCommandsOf(command string, depth int) []ExecutedCommand {
	if depth > cpMaxNesting {
		return nil
	}
	var out []ExecutedCommand
	split := cpSplitCommand(command)
	for _, part := range split.parts {
		if part.arithmetic {
			continue
		}
		words := cpSegmentWords(part.text)
		placedWords, placedIndex := cpWithoutRedirects(words)
		start := cpCommandStart(placedWords)
		if start.nested != nil {
			out = append(out, cpExecutedCommandsOf(*start.nested, depth+1)...)
			continue
		}
		at := start.at
		if at >= len(placedWords) {
			at = cpLastLauncherIndex(placedWords)
		}
		if at < 0 || at >= len(placedWords) {
			continue
		}
		program := start.program
		if program == "" {
			program = cpProgramName(placedWords[at])
		}
		if program == "" {
			continue
		}
		origIdx := 0
		if at < len(placedIndex) {
			origIdx = placedIndex[at]
		}
		var args []string
		if origIdx+1 < len(words) {
			args = append([]string{}, words[origIdx+1:]...)
		} else {
			args = []string{}
		}
		parts := make([]string, 0, 1+len(args))
		parts = append(parts, program)
		parts = append(parts, args...)
		out = append(out, ExecutedCommand{
			Program: program,
			Args:    args,
			Text:    strings.Join(parts, " "),
		})
	}
	for _, sub := range split.substitutions {
		out = append(out, cpExecutedCommandsOf(command[sub.start:sub.end], depth+1)...)
	}
	return out
}

// CommandSubstitutions returns direct executable $(…) or backtick bodies in source order.
func CommandSubstitutions(command string) []string {
	if strings.TrimSpace(command) == "" {
		return nil
	}
	subs := cpSplitCommand(command).substitutions
	sort.Slice(subs, func(i, j int) bool {
		if subs[i].start != subs[j].start {
			return subs[i].start < subs[j].start
		}
		return subs[i].end > subs[j].end
	})
	var bodies []string
	parentEnd := -1
	for _, s := range subs {
		if s.start < parentEnd {
			continue
		}
		bodies = append(bodies, command[s.start:s.end])
		parentEnd = s.end
	}
	return bodies
}

// ExecutedCommands returns every command a shell command executes at any depth.
func ExecutedCommands(command string) []ExecutedCommand {
	if strings.TrimSpace(command) == "" {
		return nil
	}
	return cpExecutedCommandsOf(command, 0)
}

func cpSubstitutionDepth(text string) (parens, braces int) {
	var quote byte
	for i := 0; i < len(text); i++ {
		ch := text[i]
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			}
			continue
		}
		if ch == '\\' {
			i++
			continue
		}
		if ch == '\'' && quote == 0 {
			quote = '\''
			continue
		}
		if ch == '"' {
			if quote == '"' {
				quote = 0
			} else {
				quote = '"'
			}
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '(' {
			parens++
			i++
			continue
		}
		if ch == '$' && i+1 < len(text) && text[i+1] == '{' {
			braces++
			i++
			continue
		}
		if ch == ')' && parens > 0 {
			parens--
		} else if ch == '}' && braces > 0 {
			braces--
		}
	}
	return parens, braces
}

// StatementArgumentEnd returns the byte offset just past a statement's last argument,
// stepping back over trailing group closers and redirections.
func StatementArgumentEnd(command string, start, end int) (int, bool) {
	if start < 0 || end > len(command) || end < start {
		return 0, false
	}
	at := end
	for {
		cursor := at
		for cursor > start && isASCIIWhitespace(command[cursor-1]) {
			cursor--
		}
		if cursor <= start {
			at = cursor
			break
		}
		closer := command[cursor-1]
		if closer != ')' && closer != '}' {
			at = cursor
			break
		}
		parens, braces := cpSubstitutionDepth(command[start : cursor-1])
		if (closer == ')' && parens > 0) || (closer == '}' && braces > 0) {
			at = cursor
			break
		}
		at = cursor - 1
	}

	type indexedWord struct {
		text  string
		index int
	}
	rawSpans := cpShellWordSpans(command[start:at])
	words := make([]indexedWord, len(rawSpans))
	for i, w := range rawSpans {
		words[i] = indexedWord{text: w.text, index: start + w.start}
	}

	for len(words) > 0 {
		last := words[len(words)-1]
		if isShellGroupingWord(last.text) || cpRedirectWordRE.MatchString(last.text) {
			at = last.index
			words = words[:len(words)-1]
			continue
		}
		if len(words) >= 2 && cpRedirectOperatorRE.MatchString(words[len(words)-2].text) {
			at = words[len(words)-2].index
			words = words[:len(words)-2]
			if len(words) > 0 && cpDigitsRE.MatchString(words[len(words)-1].text) {
				at = words[len(words)-1].index
				words = words[:len(words)-1]
			}
			continue
		}
		break
	}
	for at > start && isASCIIWhitespace(command[at-1]) {
		at--
	}
	return at, true
}

// StatementBoundary returns where a statement's own text ends and whether it leaves a group open.
func StatementBoundary(command string, start, end int) *StatementBoundaryResult {
	if start < 0 || end > len(command) || end < start {
		return nil
	}
	var part *cpSplitPart
	parts := cpSplitCommand(command).parts
	for i := range parts {
		if parts[i].start == start && parts[i].start+len(parts[i].text) == end {
			part = &parts[i]
			break
		}
	}
	if part == nil || len(part.depths) == 0 {
		return nil
	}
	enclosing := part.depths[0]
	at := len(part.text)
	for at > 0 {
		d := part.depths[at-1]
		if d < 0 || d >= enclosing {
			break
		}
		at--
	}
	for at > 0 && isASCIIWhitespace(part.text[at-1]) {
		at--
	}
	trailing := enclosing
	deepest := enclosing
	for i := 0; i < at; i++ {
		d := part.depths[i]
		if d < 0 {
			continue
		}
		trailing = d
		if d > deepest {
			deepest = d
		}
	}
	return &StatementBoundaryResult{
		TextEnd:         start + at,
		LeavesGroupOpen: deepest > enclosing && trailing > enclosing,
	}
}

// CommandTimeoutSeconds returns the largest non-repeated `timeout <N>` bound in command, or nil.
func CommandTimeoutSeconds(command string) *float64 {
	var bound *float64
	for _, seg := range CommandSegments(command) {
		if seg.TimeoutSeconds == nil || seg.Repeated {
			continue
		}
		if bound == nil || *seg.TimeoutSeconds > *bound {
			v := *seg.TimeoutSeconds
			bound = &v
		}
	}
	return bound
}

// WithoutTimeoutWrapper removes `timeout <N>` wrappers from segments matching `which`,
// returning the rewritten command and the largest lifted bound (or nil if none).
func WithoutTimeoutWrapper(command string, which func(CommandSegment) bool) (string, *float64) {
	if strings.TrimSpace(command) == "" || which == nil {
		return command, nil
	}
	type removal struct {
		start int
		end   int
	}
	var removals []removal
	var seconds *float64
	for _, located := range cpLocatedSegmentsOf(command, 0) {
		seg := located.Segment
		if seg == nil || seg.TimeoutSeconds == nil {
			continue
		}
		if located.Start == nil || located.ProgramOffset == nil {
			continue
		}
		if !which(*seg) {
			continue
		}
		start := *located.Start
		prefix := command[start:*located.ProgramOffset]
		rawSpans := cpShellWordSpans(prefix)
		type wordPos struct {
			text  string
			start int
			end   int
		}
		words := make([]wordPos, len(rawSpans))
		for i, w := range rawSpans {
			words[i] = wordPos{text: w.text, start: start + w.start, end: start + w.start + len(w.text)}
		}
		withValue := cpWrapperValueFlags["timeout"]
		for i := 0; i < len(words); i++ {
			if cpProgramName(words[i].text) != "timeout" {
				continue
			}
			next := i + 1
			for next < len(words) && strings.HasPrefix(words[next].text, "-") {
				flag := cpUnquoted(words[next].text)
				if !strings.Contains(flag, "=") && slices.Contains(withValue, flag) {
					next += 2
				} else {
					next++
				}
			}
			if next >= len(words) {
				continue
			}
			durWord := words[next]
			bound, ok := DurationSeconds(cpUnquoted(durWord.text))
			if !ok {
				continue
			}
			if seconds == nil || bound > *seconds {
				v := bound
				seconds = &v
			}
			end := durWord.end
			for end < len(command) && isASCIIWhitespace(command[end]) {
				end++
			}
			removals = append(removals, removal{start: words[i].start, end: end})
			i = next
		}
	}
	if len(removals) == 0 {
		return command, nil
	}
	sort.Slice(removals, func(i, j int) bool { return removals[i].start > removals[j].start })
	out := command
	for _, r := range removals {
		out = out[:r.start] + out[r.end:]
	}
	return out, seconds
}

// RunsInCommandPosition reports whether any command segment's text matches pattern.
func RunsInCommandPosition(command string, pattern *regexp.Regexp) bool {
	if pattern == nil {
		return false
	}
	for _, seg := range CommandSegments(command) {
		if pattern.MatchString(seg.Text) {
			return true
		}
	}
	return false
}

// CommandPlanLogRead returns the AWK program for a bounded log read that retains
// the active step boundary and discards prior steps (matching TS commandPlanLogRead).
func CommandPlanLogRead(plan CommandPlan, limit int) string {
	var markAssigns []string
	for _, step := range plan.Steps {
		markAssigns = append(markAssigns, fmt.Sprintf(`marks["%s"]=1`, step.StartMarker))
		markAssigns = append(markAssigns, fmt.Sprintf(`marks["%s"]=1`, step.EndMarker))
	}
	return fmt.Sprintf(
		"BEGIN { %s }\n"+
			"$0 in marks { marker=$0; text=\"\"; cut=0; next }\n"+
			"{ text=text $0 \"\\n\"; if(length(text)>%d) { text=substr(text,length(text)-%d+1); cut=1 } }\n"+
			"END { if(marker!=\"\") { print marker; if(cut) print \"%s\"; printf \"%%s\",text } }",
		strings.Join(markAssigns, "; "),
		limit,
		limit,
		commandLogTruncated,
	)
}
