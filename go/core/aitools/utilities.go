package aitools

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	posixpath "path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// ShellQuote wraps s in POSIX single quotes, escaping embedded single quotes safely.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

// StripControlChars removes C0 control characters except tab, LF, and CR.
func StripControlChars(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 && c != '\t' && c != '\n' && c != '\r' {
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

// ── Secret redaction ──────────────────────────────────────────────────────────

var plainSecretKeywords = []string{
	"SECRET", "PASSWORD", "PASSWD", "PWD", "TOKEN",
	"API_KEY", "APIKEY", "PRIVATE_KEY", "DATABASE_URL", "REDIS_URL",
	"CREDENTIAL", "ACCESS_KEY", "SIGNING_KEY", "ENCRYPTION_KEY",
	"CONNECTION_STRING", "SERVICE_ACCOUNT", "DSN", "SMTP_PASS", "_KEY",
}

// containsSecretKeyword matches SECRET_KEYWORDS case-insensitively, including
// AUTH(?!OR(?!IZ)) (so AUTH / AUTHORIZE / AUTHORIZATION match, but AUTHOR does not).
func containsSecretKeyword(s string) bool {
	upper := strings.ToUpper(s)
	for _, kw := range plainSecretKeywords {
		if strings.Contains(upper, kw) {
			return true
		}
	}
	idx := 0
	for idx < len(upper) {
		rel := strings.Index(upper[idx:], "AUTH")
		if rel < 0 {
			break
		}
		pos := idx + rel
		after := upper[pos+4:]
		if !strings.HasPrefix(after, "OR") || strings.HasPrefix(after, "ORIZ") {
			return true
		}
		idx = pos + 4
	}
	return false
}

var (
	secretEnvAssignLHSRE = regexp.MustCompile(`^(?:export[ \t]+)?([A-Za-z0-9_]+)$`)
	secretKeyEndWordRE   = regexp.MustCompile(`([A-Za-z0-9_]+)$`)
	secretTypeDeclRE     = regexp.MustCompile(`\btype\s+$`)
	secretUnionAfterRE   = regexp.MustCompile(`^\s*\|`)
	secretSemverRE       = regexp.MustCompile(`^[\^~]?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$`)
	secretRedactionMask  = regexp.MustCompile(`'\[REDACTED\]'|"\[REDACTED\]"|=[ \t]*\[REDACTED\]`)
	secretJSONKeyRE      = regexp.MustCompile(`(['"]?)([A-Za-z0-9_]+)(['"]?)\s*[:=]\s*`)
)

var nonSecretValues = map[string]bool{
	"current-password": true,
	"new-password":     true,
	"one-time-code":    true,
	"webauthn":         true,
	"password":         true,
	"username":         true,
}

func isWordOrPathPrev(b byte) bool {
	return isWordCharByte(b) || b == '@' || b == '/' || b == '.' || b == '-'
}

func redactSecretKeyLines(s string, codeSafe bool) string {
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		if codeSafe {
			eq := strings.IndexByte(line, '=')
			if eq <= 0 || eq+1 >= len(line) {
				continue
			}
			val := line[eq+1:]
			if val[0] == '{' || val[0] == '<' {
				continue
			}
			lhs := line[:eq]
			if m := secretEnvAssignLHSRE.FindStringSubmatch(lhs); m != nil && containsSecretKeyword(m[1]) {
				lines[i] = lhs + "=[REDACTED]"
			}
			continue
		}
		// Permissive env-dump form: last = whose LHS ends with keyword[A-Za-z0-9_]* and RHS non-empty and not opening with { or <.
		// Match JS greedy `^(.*(?:KEYWORDS)[A-Za-z0-9_]*)=(?![{<])(.+)$` by finding rightmost valid '='.
		replaced := false
		for eq := len(line) - 1; eq > 0; eq-- {
			if line[eq] != '=' || eq+1 >= len(line) {
				continue
			}
			val := line[eq+1:]
			if val[0] == '{' || val[0] == '<' {
				continue
			}
			lhs := line[:eq]
			if m := secretKeyEndWordRE.FindStringSubmatch(lhs); m != nil && containsSecretKeyword(m[1]) {
				lines[i] = lhs + "=[REDACTED]"
				replaced = true
				break
			}
		}
		_ = replaced
	}
	return strings.Join(lines, "\n")
}

func redactSecretJSONQuoted(s string, quote byte) string {
	var out strings.Builder
	i := 0
	for i < len(s) {
		loc := secretJSONKeyRE.FindStringSubmatchIndex(s[i:])
		if loc == nil {
			out.WriteString(s[i:])
			break
		}
		mStart := i + loc[0]
		mEnd := i + loc[1]
		keyName := s[i+loc[4] : i+loc[5]]
		if mEnd >= len(s) || s[mEnd] != quote {
			out.WriteString(s[i : mStart+1])
			i = mStart + 1
			continue
		}
		// Check negative lookbehind (?<![\w@/.-])
		if mStart > 0 && isWordOrPathPrev(s[mStart-1]) {
			out.WriteString(s[i : mStart+1])
			i = mStart + 1
			continue
		}
		if !containsSecretKeyword(keyName) {
			out.WriteString(s[i : mStart+1])
			i = mStart + 1
			continue
		}
		// Scan quoted value up to closing quote, newline, or EOF.
		valEnd := mEnd + 1
		closed := false
		for valEnd < len(s) {
			ch := s[valEnd]
			if ch == '\n' {
				break
			}
			if ch == '\\' {
				if valEnd+1 < len(s) && s[valEnd+1] != '\n' {
					valEnd += 2
					continue
				}
				break
			}
			if ch == quote {
				valEnd++
				closed = true
				break
			}
			valEnd++
		}
		prefix := s[mStart:mEnd]
		fullMatch := s[mStart:valEnd]
		inner := ""
		if closed && len(fullMatch)-len(prefix) >= 2 {
			inner = fullMatch[len(prefix)+1 : len(fullMatch)-1]
		} else if len(fullMatch)-len(prefix) >= 1 {
			inner = fullMatch[len(prefix)+1:]
		}
		keep := false
		if secretUnionAfterRE.MatchString(s[valEnd:]) {
			keep = true
		}
		beforeStart := max(0, mStart-16)
		if secretTypeDeclRE.MatchString(s[beforeStart:mStart]) {
			keep = true
		}
		if secretSemverRE.MatchString(inner) || inner == "" || nonSecretValues[strings.ToLower(inner)] {
			keep = true
		}
		out.WriteString(s[i:mStart])
		if keep {
			out.WriteString(fullMatch)
		} else {
			out.WriteString(prefix)
			out.WriteByte(quote)
			out.WriteString("[REDACTED]")
			out.WriteByte(quote)
		}
		i = valEnd
	}
	return out.String()
}

// RedactSecrets masks env-dump and JSON-formatted secret/credential values.
func RedactSecrets(s string) string {
	out := redactSecretKeyLines(s, false)
	out = redactSecretJSONQuoted(out, '"')
	out = redactSecretJSONQuoted(out, '\'')
	return out
}

// RedactSecretsInCode applies only anchored env-assignment redaction, preserving source code literals.
func RedactSecretsInCode(s string) string {
	return redactSecretKeyLines(s, true)
}

// AddedRedactionMask returns a newly added `[REDACTED]` placeholder in next over previous, or "".
func AddedRedactionMask(next, previous string) string {
	before := len(secretRedactionMask.FindAllString(previous, -1))
	after := secretRedactionMask.FindAllString(next, -1)
	if len(after) <= before {
		return ""
	}
	if before < len(after) {
		return after[before]
	}
	return after[0]
}

// ── Source printing / inspection classification ───────────────────────────────

var (
	utilSourceFileRE        = regexp.MustCompile(`\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|md|sql|hurl)$`)
	utilFindNotInspectionRE = regexp.MustCompile(`^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)`)
	utilSingleQuotedLitRE   = regexp.MustCompile(`^'[^']*'$`)
	utilDoubleQuotedLitRE   = regexp.MustCompile(`^"(?:[^"\\]|\\.)*"$`)
	utilSafeBareLitRE       = regexp.MustCompile(`^[a-zA-Z0-9_./:@%+,=-]+$`)
	utilSedLineRangeRE      = regexp.MustCompile(`^\d+(?:,\d+)?p$`)
	utilEnvWordRE           = regexp.MustCompile(`\.env\b`)
	utilSeparatorGapRE      = regexp.MustCompile(`^[\s;&|]*$`)
	utilTrailingGapRE       = regexp.MustCompile(`^[\s;]*$`)
	utilFilterProgramRE     = regexp.MustCompile(`^(?:head|tail|sort|uniq|wc|cut|nl|grep)$`)
	utilPrintProgramRE      = regexp.MustCompile(`^(?:cat|head|tail|nl|sed|grep|rg)$`)
	utilUnescapeDQRE        = regexp.MustCompile(`\\(["\\])`)
)

var utilInspectionPrograms = map[string]bool{"find": true, "ls": true, "wc": true}

type sourcePrintOptionSpec struct {
	flags  *regexp.Regexp
	values []string
}

var utilSourcePrintOptions = map[string]sourcePrintOptionSpec{
	"cat":  {flags: regexp.MustCompile(`^-[AbeEnstTv]+$`)},
	"head": {flags: regexp.MustCompile(`^(?:-\d+|-[qv]|-[nc]\d+|--(?:lines|bytes)=\d+)$`), values: []string{"-n", "-c"}},
	"tail": {flags: regexp.MustCompile(`^(?:-\d+|-[qv]|-[nc]\+?\d+|--(?:lines|bytes)=\+?\d+)$`), values: []string{"-n", "-c"}},
	"nl":   {flags: regexp.MustCompile(`^-b[ant]$`), values: []string{"-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"}},
	"grep": {flags: regexp.MustCompile(`^(?:-[nEHhivwxFobcsq]+|-[ABC]\d+)$`), values: []string{"-A", "-B", "-C"}},
	"rg":   {flags: regexp.MustCompile(`^(?:-[nHhivwxFocqs]+|-[ABC]\d+)$`), values: []string{"-A", "-B", "-C"}},
	"sort": {flags: regexp.MustCompile(`^-[bdfgimnruVz]+$`), values: []string{"-k", "-t"}},
	"uniq": {flags: regexp.MustCompile(`^-[cdui]+$`), values: []string{"-f", "-s", "-w"}},
	"wc":   {flags: regexp.MustCompile(`^-[clmwL]+$`)},
	"cut":  {flags: regexp.MustCompile(`^-s$`), values: []string{"-b", "-c", "-d", "-f"}},
}

func sourceReadLiteral(word string) (string, bool) {
	if strings.ContainsAny(word, "$`") {
		return "", false
	}
	if utilSingleQuotedLitRE.MatchString(word) {
		return word[1 : len(word)-1], true
	}
	if utilDoubleQuotedLitRE.MatchString(word) {
		return utilUnescapeDQRE.ReplaceAllString(word[1:len(word)-1], "$1"), true
	}
	if utilSafeBareLitRE.MatchString(word) {
		return word, true
	}
	return "", false
}

func sourcePrintFiles(program string, args []string) ([]string, bool) {
	if program == "sed" {
		if len(args) >= 2 && args[0] == "-n" && utilSedLineRangeRE.MatchString(args[1]) {
			return args[2:], true
		}
		return nil, false
	}
	opts, ok := utilSourcePrintOptions[program]
	if !ok {
		return nil, false
	}
	search := program == "grep" || program == "rg"
	var files []string
	pattern := search && slices.Contains(args, "-e")
	optionsEnded := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !optionsEnded && arg == "--" {
			optionsEnded = true
		} else if !optionsEnded && search && arg == "-e" {
			i++
			if i >= len(args) {
				return nil, false
			}
			pattern = true
		} else if !optionsEnded && slices.Contains(opts.values, arg) {
			i++
			if i >= len(args) {
				return nil, false
			}
		} else if !optionsEnded && strings.HasPrefix(arg, "-") {
			if !opts.flags.MatchString(arg) {
				return nil, false
			}
		} else if search && !pattern {
			pattern = true
		} else {
			files = append(files, arg)
		}
	}
	if search && !pattern {
		return nil, false
	}
	return files, true
}

func printsOnlyHelper(command string, inspection bool) bool {
	if utilEnvWordRE.MatchString(command) {
		return false
	}
	prints := false
	previousEnd := 0
	for _, located := range LocatedCommandSegments(command) {
		if located.Segment == nil || located.Start == nil || located.End == nil || located.ProgramOffset == nil ||
			len(located.Assignments) > 0 ||
			!utilSeparatorGapRE.MatchString(command[previousEnd:*located.Start]) ||
			strings.TrimSpace(command[*located.Start:*located.ProgramOffset]) != "" ||
			*located.ProgramOffset+len(located.Segment.Program) > len(command) ||
			command[*located.ProgramOffset:*located.ProgramOffset+len(located.Segment.Program)] != located.Segment.Program ||
			!slices.Contains([]string{"", ";", "&&", "\n", "|"}, located.Separator) ||
			located.Terminator == "&" {
			return false
		}
		previousEnd = *located.End
		program := located.Segment.Program
		label := program == "echo" || program == "printf"
		var args []string
		for _, word := range located.Segment.Args {
			if !label && word == "2>/dev/null" {
				continue
			}
			lit, ok := sourceReadLiteral(word)
			if !ok {
				return false
			}
			args = append(args, lit)
		}
		piped := located.Separator == "|" || located.Terminator == "|"
		if program == "cd" {
			if piped || len(args) != 1 || strings.HasPrefix(args[0], "-") {
				return false
			}
		} else if label {
			if piped || len(args) == 0 {
				return false
			}
			if program == "printf" {
				cleaned := strings.ReplaceAll(strings.ReplaceAll(args[0], "%%", ""), "%s", "")
				if strings.HasPrefix(args[0], "-") || strings.Contains(cleaned, "%") {
					return false
				}
			}
		} else if inspection && utilInspectionPrograms[program] && located.Separator != "|" {
			if program == "find" {
				for _, a := range args {
					if utilFindNotInspectionRE.MatchString(a) {
						return false
					}
				}
			}
			prints = true
		} else {
			filter := located.Separator == "|"
			if filter {
				if !utilFilterProgramRE.MatchString(program) {
					return false
				}
			} else if !utilPrintProgramRE.MatchString(program) {
				return false
			}
			files, ok := sourcePrintFiles(program, args)
			if !ok {
				return false
			}
			if filter {
				if len(files) != 0 {
					return false
				}
			} else {
				if len(files) == 0 {
					return false
				}
				for _, f := range files {
					if strings.HasPrefix(f, "-") || !utilSourceFileRE.MatchString(f) {
						return false
					}
				}
				prints = true
			}
		}
	}
	return prints && utilTrailingGapRE.MatchString(command[previousEnd:])
}

// PrintsOnlySource reports whether command only prints source files (with optional literal headings/filters).
func PrintsOnlySource(command string) bool {
	return printsOnlyHelper(command, false)
}

// IsReadOnlyInspection reports whether command only reads source files or lists file names/counts.
func IsReadOnlyInspection(command string) bool {
	return printsOnlyHelper(command, true)
}

// IsEnvFilePath reports whether path targets `.env`, `.env.*`, or `*.env`.
func IsEnvFilePath(path string) bool {
	base := path
	if idx := strings.LastIndexByte(path, '/'); idx >= 0 {
		base = path[idx+1:]
	}
	return base == ".env" || strings.HasPrefix(base, ".env.") || strings.HasSuffix(base, ".env")
}

// ── Budgets, pipes, redirects, and background streaming ──────────────────────

var (
	utilTimeoutPrefixRE     = regexp.MustCompile(`(?:^|[;&|]\s*|\s)timeout\s+(?:-[a-zA-Z-]+\s+)*(\d+)`)
	utilOutputWithheldRE    = regexp.MustCompile(`\|\s*(?:tail|head|grep|egrep|fgrep|sort|uniq|wc|jq)\b`)
	utilTrailingTailRE      = regexp.MustCompile(`\s*\|\s*tail(?:\s+-n)?\s+[-+]?\d+\s*$`)
	utilTrailingHeadRE      = regexp.MustCompile(`\s*\|\s*head(?:\s+-n)?\s+-?\d+\s*$`)
	utilReporterFlagRE      = regexp.MustCompile(`--reporter(=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))`)
	utilStatusCaptureRE     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=(?:\$\?|"\$\?"|\$\{\?\})$`)
	utilStatusExitArithRE   = regexp.MustCompile(`^[A-Za-z0-9_|&+\-*/%^<>=!~() \t]*$`)
	utilStatusEchoPrintfRE  = regexp.MustCompile(`^(?:echo|printf)\b`)
	utilStatusExitRE        = regexp.MustCompile(`^exit(?:\s+\S+)?$`)
	utilStatusExitArithFull = regexp.MustCompile(`^exit\s+\$\(\((.*)\)\)$`)
	utilStepSplitRE         = regexp.MustCompile(`&&|\|\||;`)
	utilEmptyGroupRE        = regexp.MustCompile(`^[\s)}]*$`)
	utilTrailingCloserRE    = regexp.MustCompile(`[\s)}]+$`)
	utilFDJoinRE            = regexp.MustCompile(`\d?>&\d`)
	utilPWJSONEnvRE         = regexp.MustCompile(`(?:^|[\s;])PLAYWRIGHT_JSON_OUTPUT_FILE=`)
	utilPlaywrightTestSegRE = regexp.MustCompile(`^playwright\s+test\b`)
	utilBudgetFlagRE        = regexp.MustCompile(`^(--[A-Za-z][\w-]*)=(\S+)$`)
	utilConfigArgRE         = regexp.MustCompile(`(?:^|[\s;&|(])(?:--config|-c)(?:=|\s+)`)
	utilBareConfigValRE     = regexp.MustCompile(`^[^\s;&|)]*`)
)

// PlaywrightFailuresInlineEnv is the Playwright list-reporter env switch for inline failure printing.
const PlaywrightFailuresInlineEnv = "PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE"

var utilPrintingReporters = map[string]bool{
	"list": true, "line": true, "dot": true, "basic": true, "spec": true,
}

var utilSuiteRunCommands = []*regexp.Regexp{
	regexp.MustCompile(`^playwright\s+test\b`),
	regexp.MustCompile(`^vitest\b`),
	regexp.MustCompile(`^hurl\s+[^|\n]*(?:--test|\.hurl)`),
	regexp.MustCompile(`^run-(?:api-)?(?:hurl-)?tests?[\w-]*\.sh\b`),
}

// DeclaredBudgetSeconds returns the largest timeout declared by command or timeoutParam (ms), in seconds.
func DeclaredBudgetSeconds(command string, timeoutParamMS float64) int {
	declared := 0
	for _, idx := range utilTimeoutPrefixRE.FindAllStringSubmatchIndex(command, -1) {
		end := idx[3]
		if end < len(command) && ((command[end] >= '0' && command[end] <= '9') || command[end] == '.') {
			continue
		}
		if n, err := strconv.Atoi(command[idx[2]:idx[3]]); err == nil && n > declared {
			declared = n
		}
	}
	if !math.IsNaN(timeoutParamMS) && !math.IsInf(timeoutParamMS, 0) && timeoutParamMS > 0 {
		secs := int(math.Round(timeoutParamMS / 1000.0))
		if secs > declared {
			declared = secs
		}
	}
	return declared
}

// OutputIsWithheldUntilExit reports whether command pipes into a block-buffering filter.
func OutputIsWithheldUntilExit(command string) bool {
	return utilOutputWithheldRE.MatchString(command)
}

// OutputRedirectTarget returns the file target a foreground command redirects its stdout to, or "".
func OutputRedirectTarget(command string) string {
	last := ""
	for _, st := range LocatedCommandSegments(command) {
		if st.Terminator == "&" {
			continue
		}
		if st.RedirectTarget != nil {
			last = *st.RedirectTarget
		}
	}
	return last
}

type reporterFlagMatch struct {
	start     int
	end       int
	separator string
	values    []string
}

func lastReporterFlag(step string) *reporterFlagMatch {
	matches := utilReporterFlagRE.FindAllStringSubmatchIndex(step, -1)
	if len(matches) == 0 {
		return nil
	}
	last := matches[len(matches)-1]
	val := ""
	if last[4] >= 0 {
		val = step[last[4]:last[5]]
	} else if last[6] >= 0 {
		val = step[last[6]:last[7]]
	} else if last[8] >= 0 {
		val = step[last[8]:last[9]]
	}
	var values []string
	for _, part := range strings.Split(val, ",") {
		t := strings.TrimSpace(part)
		if t != "" {
			values = append(values, t)
		}
	}
	return &reporterFlagMatch{
		start:     last[0],
		end:       last[1],
		separator: step[last[2]:last[3]],
		values:    values,
	}
}

func isStatusOnlyStep(step string) bool {
	text := strings.TrimSpace(step)
	withoutCloser := utilTrailingCloserRE.ReplaceAllString(text, "")
	if utilStatusEchoPrintfRE.MatchString(withoutCloser) || withoutCloser == "true" {
		return true
	}
	if utilStatusExitRE.MatchString(withoutCloser) {
		return true
	}
	if utilStatusCaptureRE.MatchString(withoutCloser) {
		return true
	}
	if m := utilStatusExitArithFull.FindStringSubmatch(text); m != nil {
		return utilStatusExitArithRE.MatchString(m[1])
	}
	return false
}

// StreamingBackgroundResult is returned by StreamingBackgroundCommand.
type StreamingBackgroundResult struct {
	Command    string   `json:"command"`
	Changes    []string `json:"changes"`
	ReportPath string   `json:"reportPath,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// StreamingBackgroundCommand rewrites a command for detached background execution so
// suite progress streams live into the log, filters after runners are dropped, and
// optional Playwright JSON reporting + request exclusions are wired cleanly.
func StreamingBackgroundCommand(command string, ctx *DiagnosisRunContext, reportPath string) StreamingBackgroundResult {
	if _, hasPlan := ParseCommandPlan(command); hasPlan {
		return StreamingBackgroundResult{Command: command, Changes: []string{}}
	}
	if CommandRunsNoTests(command) {
		return StreamingBackgroundResult{Command: command, Changes: []string{}}
	}
	changes := []string{}
	out := ResolvePlaywrightSelectionPaths(command, "")
	if out != command {
		changes = append(changes,
			"Resolved dot-relative Playwright file selections to absolute paths against the runner’s "+
				"working directory: Playwright matches positional selections against absolute test-file paths.",
		)
	}
	filteredCmd, filteredDrops := suiteFilterDrops(out)
	if len(filteredDrops) > 0 {
		out = filteredCmd
		for _, dropped := range filteredDrops {
			tailOnly := utilTrailingTailRE.FindString(dropped)
			if tailOnly != "" && strings.TrimSpace(tailOnly) == dropped {
				changes = append(changes,
					fmt.Sprintf("Dropped the trailing `%s`: it holds all output back until the command ends, "+
						"and wait_for_task returns the end of the log anyway.", dropped))
			} else {
				changes = append(changes,
					fmt.Sprintf("Dropped `%s` from after the test runner: a filtered log cannot be "+
						"diagnosed — the failing test’s own error is not in it — and wait_for_task returns the "+
						"end of the full log anyway.", dropped))
			}
		}
	}
	if loc := utilTrailingTailRE.FindStringIndex(out); loc != nil {
		dropped := strings.TrimSpace(out[loc[0]:loc[1]])
		out = out[:loc[0]]
		changes = append(changes,
			fmt.Sprintf("Dropped the trailing `%s`: it holds all output back until the command ends, "+
				"and wait_for_task returns the end of the log anyway.", dropped))
	}
	if loc := utilTrailingHeadRE.FindStringIndex(out); loc != nil && IsPlaywrightRunCommand(out) {
		dropped := strings.TrimSpace(out[loc[0]:loc[1]])
		out = out[:loc[0]]
		changes = append(changes,
			fmt.Sprintf("Dropped the trailing `%s`: Playwright prints its pass/fail count last, and it would be cut.", dropped))
	}

	parts := utilStepSplitRE.Split(out, -1)
	stepIndex := len(parts) - 1
	for stepIndex > 0 && (utilEmptyGroupRE.MatchString(parts[stepIndex]) || isStatusOnlyStep(parts[stepIndex])) {
		stepIndex--
	}
	rawLastStep := ""
	if stepIndex >= 0 && stepIndex < len(parts) {
		rawLastStep = parts[stepIndex]
	}
	lastStep := utilTrailingCloserRE.ReplaceAllString(rawLastStep, "")
	stepStart := len(out)
	if rawLastStep != "" {
		if idx := strings.LastIndex(out, rawLastStep); idx >= 0 {
			stepStart = idx
		} else {
			stepStart = 0
		}
	}

	runRedirect := OutputRedirectTarget(lastStep)
	finalPlaywrightRun := false
	if IsPlaywrightRunCommand(lastStep) {
		if runRedirect == "" {
			finalPlaywrightRun = !strings.Contains(utilFDJoinRE.ReplaceAllString(lastStep, ""), ">")
		} else {
			finalPlaywrightRun = runRedirect == OutputRedirectTarget(out)
		}
	}

	addToRun := func(flag string) bool {
		run := lastSuiteRun(out)
		if run == nil {
			return false
		}
		runner := run.located[run.at]
		if runner.start == nil || runner.end == nil {
			return false
		}
		at, ok := StatementArgumentEnd(out, *runner.start, *runner.end)
		if !ok {
			return false
		}
		out = out[:at] + " " + flag + out[at:]
		return true
	}

	var reporters *reporterFlagMatch
	if finalPlaywrightRun {
		reporters = lastReporterFlag(lastStep)
	}
	reportWanted := reportPath != "" && finalPlaywrightRun &&
		!utilPWJSONEnvRE.MatchString(out) &&
		(reporters == nil || !slices.Contains(reporters.values, "json"))

	report := ""
	if reporters != nil {
		var printing []string
		for _, v := range reporters.values {
			if utilPrintingReporters[v] {
				printing = append(printing, v)
			}
		}
		printerRewrite := len(printing) > 0 && !(len(printing) == 1 && printing[0] == "list")
		addReport := reportWanted && !slices.Contains(reporters.values, "json")
		if printerRewrite || addReport {
			placed := false
			var kept []string
			for _, v := range reporters.values {
				if !utilPrintingReporters[v] {
					kept = append(kept, v)
					continue
				}
				if placed {
					continue
				}
				placed = true
				kept = append(kept, "list")
			}
			printers := strings.Join(kept, ",")
			if addReport {
				kept = append(kept, "json")
			}
			out = out[:stepStart] +
				lastStep[:reporters.start] +
				"--reporter" + reporters.separator + strings.Join(kept, ",") +
				lastStep[reporters.end:] +
				rawLastStep[len(lastStep):] +
				out[stepStart+len(rawLastStep):]
			if printerRewrite {
				if slices.Contains(printing, "list") {
					var droppedReporters []string
					for _, v := range printing {
						if v != "list" {
							droppedReporters = append(droppedReporters, v)
						}
					}
					changes = append(changes,
						fmt.Sprintf("Dropped `%s` from your `--reporter=%s`: "+
							"two reporters that both print each failure write every test result into the log "+
							"twice — the whole log doubled for nothing (X1 flash-m83) — so this run keeps "+
							"`list` alone.", strings.Join(droppedReporters, ","), strings.Join(reporters.values, ",")))
				} else {
					changes = append(changes,
						fmt.Sprintf("Switched the test reporters to `--reporter%s%s`: "+
							"`list` writes each test result as it finishes and is the shape the platform reads "+
							"back from a background run, and it is the only printing reporter — two of them "+
							"write every result into the log twice (X1 flash-m83).", reporters.separator, printers))
				}
			}
			if addReport {
				report = reportPath
			}
		}
	} else if finalPlaywrightRun {
		flag := "--reporter=list"
		if reportWanted {
			flag = "--reporter=list,json"
		}
		if addToRun(flag) {
			if reportWanted {
				report = reportPath
			}
			changes = append(changes,
				"Added `--reporter=list` so each test result is written to the log as it finishes "+
					"(the config reporter may print nothing until the end).")
		}
	}

	if report != "" {
		out = fmt.Sprintf("export %s=%s; %s", PlaywrightReportEnv, ShellQuote(report), out)
	}
	out = fmt.Sprintf("export %s=1; %s", PlaywrightFailuresInlineEnv, out)

	hasPrintingReporter := false
	if reporters != nil {
		for _, v := range reporters.values {
			if utilPrintingReporters[v] {
				hasPrintingReporter = true
				break
			}
		}
	}
	endsOnListReporter := finalPlaywrightRun && (reporters == nil || hasPrintingReporter)
	if endsOnListReporter {
		changes = append(changes,
			"Each failure’s own error is now written into the log as that test fails, not only in the "+
				"summary at the end — so a run that is still walking already says what its failures are, "+
				"and you need not wait for it to end to start on them.")
	}
	if finalPlaywrightRun {
		var approved []string
		if ctx != nil {
			approved = ctx.ApprovedExclusions
		}
		scopedCmd, scopedNote := RequestScopedCommand(out, approved, ShellQuote)
		out = scopedCmd
		if scopedNote != "" {
			changes = append(changes, scopedNote)
		}
	}
	earlierCmd, earlierChanges := earlierPlaywrightReporters(out)
	if len(earlierChanges) > 0 {
		out = earlierCmd
		changes = append(changes, earlierChanges...)
	}
	return StreamingBackgroundResult{
		Command:    out,
		Changes:    changes,
		ReportPath: report,
	}
}

func earlierPlaywrightReporters(command string) (string, []string) {
	located := utilLocatedSegments(command)
	var runs []int
	for i, entry := range located {
		if matchesAnySuiteRun(entry.segment.Text) {
			runs = append(runs, i)
		}
	}
	type rewrite struct {
		kind string
		from string
	}
	var rewrites []rewrite
	out := command
	if len(runs) > 1 {
		for i := len(runs) - 2; i >= 0; i-- {
			site := located[runs[i]]
			if site.start == nil || site.end == nil {
				continue
			}
			raw := out[*site.start:*site.end]
			if !IsPlaywrightRunCommand(raw) {
				continue
			}
			reporters := lastReporterFlag(raw)
			if reporters == nil {
				insertAt, ok := StatementArgumentEnd(out, *site.start, *site.end)
				if !ok {
					continue
				}
				out = out[:insertAt] + " --reporter=list" + out[insertAt:]
				rewrites = append(rewrites, rewrite{kind: "added"})
				continue
			}
			var printing []string
			for _, v := range reporters.values {
				if utilPrintingReporters[v] {
					printing = append(printing, v)
				}
			}
			if len(printing) == 0 || (len(printing) == 1 && printing[0] == "list") {
				continue
			}
			placed := false
			var kept []string
			for _, v := range reporters.values {
				if !utilPrintingReporters[v] {
					kept = append(kept, v)
					continue
				}
				if placed {
					continue
				}
				placed = true
				kept = append(kept, "list")
			}
			out = out[:*site.start+reporters.start] +
				"--reporter" + reporters.separator + strings.Join(kept, ",") +
				out[*site.start+reporters.end:]
			kind := "switched"
			if slices.Contains(printing, "list") {
				kind = "dropped"
			}
			rewrites = append(rewrites, rewrite{kind: kind, from: strings.Join(reporters.values, ",")})
		}
	}
	countKind := func(kind string) int {
		n := 0
		for _, r := range rewrites {
			if r.kind == kind {
				n++
			}
		}
		return n
	}
	var changes []string
	if n := countKind("added"); n > 0 {
		which := "each earlier test run"
		if n == 1 {
			which = "the earlier test run"
		}
		changes = append(changes,
			fmt.Sprintf("Added `--reporter=list` to %s so each test result is written to the log as it finishes (a config reporter may print nothing until the end).", which))
	}
	if n := countKind("switched"); n > 0 {
		which := "each earlier test run’s"
		if n == 1 {
			which = "the earlier test run’s"
		}
		changes = append(changes,
			fmt.Sprintf("Switched %s reporters to `--reporter=list`: `list` writes each test result as it finishes and is the shape the platform reads back, and it is the only printing reporter — two of them write every result into the log twice (X1 flash-m83).", which))
	}
	if n := countKind("dropped"); n > 0 {
		from := ""
		for _, r := range rewrites {
			if r.kind == "dropped" {
				from = r.from
				break
			}
		}
		which := "each earlier test run’s"
		if n == 1 {
			which = "the earlier test run’s"
		}
		changes = append(changes,
			fmt.Sprintf("Dropped a second printing reporter from %s `--reporter=%s`: two reporters that both print each failure write every test result into the log twice, so this run keeps `list` alone.", which, from))
	}
	return out, changes
}

// WithPlaywrightRunReport appends Playwright's standard `json` reporter to a foreground
// Playwright command that already specifies `--reporter`, wiring PLAYWRIGHT_JSON_OUTPUT_FILE.
func WithPlaywrightRunReport(command, reportPath string) (string, string) {
	if reportPath == "" || !IsPlaywrightRunCommand(command) || utilPWJSONEnvRE.MatchString(command) {
		return command, ""
	}
	run := lastSuiteRun(command)
	if run == nil {
		return command, ""
	}
	runner := run.located[run.at]
	if runner.start == nil || runner.end == nil {
		return command, ""
	}
	at, ok := StatementArgumentEnd(command, *runner.start, *runner.end)
	if !ok {
		return command, ""
	}
	flag := lastReporterFlag(command[*runner.start:at])
	if flag == nil || slices.Contains(flag.values, "json") {
		return command, ""
	}
	start := *runner.start + flag.start
	end := *runner.start + flag.end
	vals := append(slices.Clone(flag.values), "json")
	rewritten := command[:start] + "--reporter" + flag.separator + strings.Join(vals, ",") + command[end:]
	return fmt.Sprintf("export %s=%s; %s", PlaywrightReportEnv, ShellQuote(reportPath), rewritten), reportPath
}

func matchesAnySuiteRun(text string) bool {
	for _, re := range utilSuiteRunCommands {
		if re.MatchString(text) {
			return true
		}
	}
	return false
}

// SuiteRunStatements returns every command-position suite-running statement in command.
func SuiteRunStatements(command string) []string {
	command = LogicalCommandText(command)
	if CommandRunsNoTests(command) {
		return []string{}
	}
	var out []string
	for _, seg := range CommandSegments(command) {
		if matchesAnySuiteRun(seg.Text) && !CommandRunsNoTests(seg.Text) {
			out = append(out, seg.Text)
		}
	}
	if out == nil {
		return []string{}
	}
	return out
}

// IsSuiteRunCommand reports whether command invokes a whole test suite (Playwright, Vitest, Hurl).
func IsSuiteRunCommand(command string) bool {
	return len(SuiteRunStatements(command)) > 0
}

// RepeatedSuiteRunError refuses commands consisting exclusively of identical repeated suite runs.
func RepeatedSuiteRunError(command string) string {
	if CommandRunsNoTests(command) {
		return ""
	}
	steps := LocatedCommandSegments(command)
	if len(steps) <= 1 {
		return ""
	}
	first := steps[0]
	if first.Segment == nil {
		return ""
	}
	firstAssign := strings.Join(first.Assignments, "\x00")
	for _, step := range steps {
		if step.Segment == nil || step.Start == nil || step.End == nil ||
			step.RedirectTarget != nil ||
			step.Separator == "|" || step.Terminator == "|" ||
			!matchesAnySuiteRun(step.Segment.Text) ||
			step.Segment.Text != first.Segment.Text ||
			strings.Join(step.Assignments, "\x00") != firstAssign {
			return ""
		}
		for _, arg := range step.Segment.Args {
			if strings.ContainsAny(arg, "<>") {
				return ""
			}
		}
	}
	last := steps[len(steps)-1]
	single := StreamingBackgroundCommand(command[*last.Start:*last.End], nil, "").Command
	times := fmt.Sprintf("%d times", len(steps))
	if len(steps) == 2 {
		times = "twice"
	}
	stepDescs := make([]string, len(steps))
	for i, st := range steps {
		stepDescs[i] = fmt.Sprintf("step %d: `%s`", i+1, st.Segment.Text)
	}
	return fmt.Sprintf(
		"This command runs the suite %s (%s). One walk is the measurement; run exactly one: `%s`",
		times, strings.Join(stepDescs, ", "), single,
	)
}

type utilLocatedSeg struct {
	segment CommandSegment
	start   *int
	end     *int
	between string
}

func utilLocatedSegments(command string) []utilLocatedSeg {
	var out []utilLocatedSeg
	for _, loc := range LocatedCommandSegments(command) {
		if loc.Segment == nil {
			continue
		}
		out = append(out, utilLocatedSeg{
			segment: *loc.Segment,
			start:   loc.Start,
			end:     loc.End,
			between: loc.Separator,
		})
	}
	return out
}

type utilSuiteSite struct {
	located []utilLocatedSeg
	at      int
}

func suiteRunSites(command string) []utilSuiteSite {
	if CommandRunsNoTests(command) {
		return nil
	}
	located := utilLocatedSegments(command)
	var sites []utilSuiteSite
	for i, item := range located {
		if matchesAnySuiteRun(item.segment.Text) {
			sites = append(sites, utilSuiteSite{located: located, at: i})
		}
	}
	return sites
}

func lastSuiteRun(command string) *utilSuiteSite {
	sites := suiteRunSites(command)
	if len(sites) == 0 {
		return nil
	}
	s := sites[len(sites)-1]
	return &s
}

func lastSuitePipeline(command string) *utilSuiteSite {
	run := lastSuiteRun(command)
	if run == nil {
		return nil
	}
	for i := run.at + 1; i < len(run.located); i++ {
		if strings.TrimSpace(run.located[i].between) != "|" {
			return nil
		}
	}
	return run
}

func suiteRunnerArguments(command string) (start, end, at int, ok bool) {
	run := lastSuiteRun(command)
	if run == nil {
		return 0, 0, 0, false
	}
	runner := run.located[run.at]
	if runner.start == nil || runner.end == nil {
		return 0, 0, 0, false
	}
	argEnd, valid := StatementArgumentEnd(command, *runner.start, *runner.end)
	if !valid {
		return 0, 0, 0, false
	}
	return *runner.start, *runner.end, argEnd, true
}

// SuiteRunBudgetCommand writes suite budget flags (`--name=value`) onto the last suite runner's arguments.
func SuiteRunBudgetCommand(command string, flags []string) (rewritten string, placed []string, unplaced []string) {
	placed = []string{}
	unplaced = []string{}
	out := command
	for _, flag := range flags {
		parts := utilBudgetFlagRE.FindStringSubmatch(flag)
		if parts == nil {
			unplaced = append(unplaced, flag)
			continue
		}
		name, value := parts[1], parts[2]
		start, _, at, ok := suiteRunnerArguments(out)
		if !ok {
			unplaced = append(unplaced, flag)
			continue
		}
		re := regexp.MustCompile(`(?:^|[\s;&|(])` + regexp.QuoteMeta(name) + `(?:=|\s+)(['"]?)(\d[\d_]*)`)
		text := out[start:at]
		var lastIdx []int
		for _, m := range re.FindAllStringSubmatchIndex(text, -1) {
			end := m[5]
			if end < len(text) && (isWordCharByte(text[end]) || text[end] == '%' || text[end] == '.') {
				continue
			}
			lastIdx = m
		}
		if lastIdx != nil {
			digitsStart := start + lastIdx[4]
			digitsEnd := start + lastIdx[5]
			out = out[:digitsStart] + value + out[digitsEnd:]
			placed = append(placed, name+"="+value)
			continue
		}
		out = out[:at] + " " + flag + out[at:]
		placed = append(placed, flag)
	}
	return out, placed, unplaced
}

// SuiteRunConfigCommand replaces or appends `--config=<config>` on the last suite runner.
func SuiteRunConfigCommand(command, config string) (string, bool) {
	start, _, at, ok := suiteRunnerArguments(command)
	if !ok {
		return command, false
	}
	text := command[start:at]
	type span struct{ start, end int }
	var last *span
	cursor := 0
	for cursor < len(text) {
		loc := utilConfigArgRE.FindStringIndex(text[cursor:])
		if loc == nil {
			break
		}
		valStart := cursor + loc[1]
		if valStart >= len(text) {
			break
		}
		q := text[valStart]
		if q == '"' || q == '\'' {
			closeRel := strings.IndexByte(text[valStart+1:], q)
			if closeRel < 0 {
				cursor = valStart + 1
				continue
			}
			closeIdx := valStart + 1 + closeRel
			s := span{start: valStart + 1, end: closeIdx}
			last = &s
			cursor = closeIdx + 1
		} else {
			val := utilBareConfigValRE.FindString(text[valStart:])
			if val == "" {
				cursor = valStart + 1
				continue
			}
			s := span{start: valStart, end: valStart + len(val)}
			last = &s
			cursor = valStart + len(val)
		}
	}
	if last == nil {
		return command[:at] + " --config=" + config + command[at:], true
	}
	from := start + last.start
	to := start + last.end
	return command[:from] + config + command[to:], true
}

// WithoutSuiteTimeout removes `timeout <N>` wrappers from suite-running segments.
func WithoutSuiteTimeout(command string) (string, *float64) {
	return WithoutTimeoutWrapper(command, func(seg CommandSegment) bool {
		return IsSuiteRunCommand(seg.Text)
	})
}

// IsPlaywrightRunCommand reports whether command executes `playwright test` (excluding informational modes).
func IsPlaywrightRunCommand(command string) bool {
	if CommandRunsNoTests(command) {
		return false
	}
	for _, seg := range CommandSegments(command) {
		if utilPlaywrightTestSegRE.MatchString(seg.Text) {
			return true
		}
	}
	return false
}

// SuiteFilterStrip is the result of StripTrailingSuiteFilters.
type SuiteFilterStrip struct {
	Command string `json:"command"`
	Dropped string `json:"dropped"`
}

type suiteFilterCutItem struct {
	cut     int
	dropEnd int
	dropped string
}

func suiteFilterCut(command string, located []utilLocatedSeg, at int) *suiteFilterCutItem {
	end := at
	for i := at + 1; i < len(located); i++ {
		if strings.TrimSpace(located[i].between) != "|" {
			break
		}
		end = i
	}
	first := end + 1
	for i := end; i > at; i-- {
		if !IsOutputOnlyFilter(located[i].segment) {
			break
		}
		first = i
	}
	if first == end+1 {
		return nil
	}
	prev := located[first-1]
	stage := located[first]
	lastDropped := located[end]
	if prev.end == nil || stage.start == nil || lastDropped.end == nil {
		return nil
	}
	var boundaries []StatementBoundaryResult
	for i := first; i <= end; i++ {
		ds := located[i]
		if ds.start == nil || ds.end == nil {
			return nil
		}
		b := StatementBoundary(command, *ds.start, *ds.end)
		if b == nil || b.LeavesGroupOpen {
			return nil
		}
		if i < end && b.TextEnd != *ds.end {
			return nil
		}
		boundaries = append(boundaries, *b)
	}
	if len(boundaries) == 0 {
		return nil
	}
	dropEnd := boundaries[len(boundaries)-1].TextEnd
	pipe := strings.IndexByte(stage.between, '|')
	if pipe < 0 {
		return nil
	}
	cut := *prev.end + pipe
	if cut < 0 || dropEnd < cut || dropEnd > len(command) {
		return nil
	}
	return &suiteFilterCutItem{
		cut:     cut,
		dropEnd: dropEnd,
		dropped: strings.TrimSpace(command[cut:dropEnd]),
	}
}

func suiteFilterDrops(command string) (string, []string) {
	var cuts []suiteFilterCutItem
	for _, site := range suiteRunSites(command) {
		if cut := suiteFilterCut(command, site.located, site.at); cut != nil {
			cuts = append(cuts, *cut)
		}
	}
	if len(cuts) == 0 {
		return command, nil
	}
	sorted := slices.Clone(cuts)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].cut > sorted[j].cut })
	out := command
	for _, c := range sorted {
		out = strings.TrimRightFunc(out[:c.cut], func(r rune) bool { return r <= 0x7f && isASCIIWhitespace(byte(r)) }) + out[c.dropEnd:]
	}
	drops := make([]string, len(cuts))
	for i, c := range cuts {
		drops[i] = c.dropped
	}
	return out, drops
}

// StripTrailingSuiteFilters removes provably output-only filter stages piped after suite runners.
func StripTrailingSuiteFilters(command string) SuiteFilterStrip {
	out, drops := suiteFilterDrops(command)
	return SuiteFilterStrip{Command: out, Dropped: strings.Join(drops, " ")}
}

// SuiteRunPipelinePlacement describes whether a suite runner's exit code is shadowed by a pipe stage.
type SuiteRunPipelinePlacement struct {
	Piped    bool `json:"piped"`
	Unplaced bool `json:"unplaced"`
}

// SuiteRunPipelinePlacementOf classifies where the suite runner's exit code comes from.
func SuiteRunPipelinePlacementOf(command string) SuiteRunPipelinePlacement {
	located := utilLocatedSegments(command)
	if pipeline := lastSuitePipeline(command); pipeline != nil {
		unplaced := false
		for _, stage := range pipeline.located[pipeline.at:] {
			if stage.start == nil {
				unplaced = true
				break
			}
		}
		return SuiteRunPipelinePlacement{
			Piped:    len(pipeline.located) > pipeline.at+1,
			Unplaced: unplaced,
		}
	}
	if CommandRunsNoTests(command) {
		return SuiteRunPipelinePlacement{}
	}
	for _, stage := range located {
		if matchesAnySuiteRun(stage.segment.Text) {
			return SuiteRunPipelinePlacement{Piped: false, Unplaced: stage.start == nil}
		}
	}
	return SuiteRunPipelinePlacement{}
}

// SuiteRunPipedAfterRunner reports whether a non-dropped pipeline stage still follows the last suite runner.
func SuiteRunPipedAfterRunner(command string) bool {
	return SuiteRunPipelinePlacementOf(command).Piped
}

// SuiteRunPriorityLaunch wraps a detached suite command launch in probed nice/ionice commands.
func SuiteRunPriorityLaunch(command, launch string) (string, string) {
	if !IsSuiteRunCommand(command) {
		return launch, ""
	}
	return "p=''; nice -n 10 true >/dev/null 2>&1 && p='nice -n 10'; " +
			`ionice -c3 true >/dev/null 2>&1 && p="$p ionice -c3"; ` +
			"$p " + launch,
		"Started at lower CPU and IO priority, so commands you run while it works stay " +
			"responsive (the suite itself may take a little longer)."
}

// ── Command blocking ──────────────────────────────────────────────────────────

var (
	blockProcEnvironRE   = regexp.MustCompile(`^/proc/(?:\d+|self)/environ(?:/|$)`)
	blockProcPathRE      = regexp.MustCompile(`^/proc(?:/|$)`)
	blockAnyProcPathRE   = regexp.MustCompile(`/proc(?:/|$)`)
	blockMolSecretsRE    = regexp.MustCompile(`^/etc/mol(?:/|$)`)
	blockEtcEnvRE        = regexp.MustCompile(`^/etc/environment(?:/|\.|$)`)
	blockDeclarePrintRE  = regexp.MustCompile(`^-[A-Za-z]*[px]`)
	blockInterpEnvDumpRE = regexp.MustCompile(`(?i)(?:^|\s)(?:-e|-c)\s[^\n]*(?:os\.environ|process\.env|ENV\[|%ENV|ENVIRON)`)
	blockProcRedirectRE  = regexp.MustCompile(`(?i)<\s*/proc/(?:\d+|self)/environ`)
	blockMolRedirectRE   = regexp.MustCompile(`(?i)<\s*/etc/mol`)
)

var blockInterpreters = map[string]bool{
	"node": true, "perl": true, "python": true, "python2": true, "python3": true, "ruby": true,
}

func readsSecretFile(program string, args []string) bool {
	words := make([]string, len(args))
	for i, a := range args {
		words[i] = cpUnquotedWord(a)
	}
	first := ""
	if len(words) > 0 {
		first = words[0]
	}
	switch program {
	case "cat":
		for _, w := range words {
			if blockEtcEnvRE.MatchString(w) || strings.HasPrefix(w, "/root/.bashrc") ||
				blockProcEnvironRE.MatchString(w) || blockMolSecretsRE.MatchString(w) {
				return true
			}
		}
	case "sed", "awk", "cp":
		for _, w := range words {
			if blockProcEnvironRE.MatchString(w) || blockMolSecretsRE.MatchString(w) {
				return true
			}
		}
	case "xargs":
		for _, w := range words {
			if blockProcEnvironRE.MatchString(w) {
				return true
			}
		}
	case "dd":
		for _, w := range words {
			if blockAnyProcPathRE.MatchString(w) || blockMolSecretsRE.MatchString(w) {
				return true
			}
		}
	case "base64", "head", "less", "od", "strings", "tail", "xxd":
		if blockProcPathRE.MatchString(first) {
			return true
		}
		for _, w := range words {
			if blockMolSecretsRE.MatchString(w) {
				return true
			}
		}
	}
	return false
}

func dumpsEnvironment(program string, args []string) bool {
	words := make([]string, len(args))
	for i, a := range args {
		words[i] = cpUnquotedWord(a)
	}
	switch program {
	case "env", "printenv":
		return true
	case "export":
		for _, w := range words {
			if w != "-p" && w != "--print" {
				return false
			}
		}
		return true
	case "set":
		return len(words) == 0
	case "declare":
		if len(words) == 0 {
			return true
		}
		allFlags := true
		hasPrint := false
		for _, w := range words {
			if !strings.HasPrefix(w, "-") {
				allFlags = false
				break
			}
			if blockDeclarePrintRE.MatchString(w) {
				hasPrint = true
			}
		}
		return allFlags && hasPrint
	}
	return false
}

func dumpsEnvironmentFromInterpreter(program, text string) bool {
	return blockInterpreters[program] && blockInterpEnvDumpRE.MatchString(text)
}

// CheckBlockedCommand checks whether command attempts to dump environment variables
// or read platform secrets, returning an actionable block message or "" if allowed.
func CheckBlockedCommand(command string) string {
	const envDumpSteer = " Nothing in this command ran — none of its other parts either, so run those again " +
		"without the dump." +
		" You do NOT need to dump it: the managed service values (DATABASE_URL, etc.) are already " +
		"in the process environment — read them IN CODE via process.env / your config loader, or " +
		"check the project's provisioned env file to see WHICH services exist. Printing them only " +
		"leaks secrets into the transcript. To check whether ONE variable is set without printing " +
		"it: `test -n \"$NAME\" && echo set || echo missing`."
	statements := ExecutedCommands(command)
	for _, s := range statements {
		if dumpsEnvironment(s.Program, s.Args) || readsSecretFile(s.Program, s.Args) {
			return "Command blocked: dumping environment variables is not allowed." + envDumpSteer
		}
	}
	if blockProcRedirectRE.MatchString(command) {
		return "Command blocked: /proc/environ access is not allowed." + envDumpSteer
	}
	if blockMolRedirectRE.MatchString(command) {
		return "Command blocked: /etc/mol (platform secrets) access is not allowed." + envDumpSteer
	}
	for _, s := range statements {
		if dumpsEnvironmentFromInterpreter(s.Program, s.Text) {
			return "Command blocked: dumping the environment from an interpreter is not allowed." + envDumpSteer
		}
	}
	return ""
}

// ── Path resolution & glob helpers ────────────────────────────────────────────

func rootedPath(p, projectRoot string) string {
	clean := strings.ReplaceAll(p, "\x00", "")
	if strings.HasPrefix(clean, "/") {
		return posixpath.Clean(clean)
	}
	return posixpath.Clean(projectRoot + "/" + clean)
}

// ResolvePath resolves path within projectRoot, clamping escapes back to projectRoot.
func ResolvePath(p, projectRoot string) string {
	root := posixResolve(projectRoot)
	if p == "" || p == "/" {
		return root
	}
	resolved := rootedPath(p, root)
	prefix := root + "/"
	if root == "/" {
		prefix = "/"
	}
	if resolved != root && !strings.HasPrefix(resolved, prefix) {
		return root
	}
	return resolved
}

// IsOutsideRoot reports whether path escapes projectRoot.
func IsOutsideRoot(p, projectRoot string) bool {
	if p == "" || p == "/" {
		return false
	}
	root := posixResolve(projectRoot)
	resolved := rootedPath(p, root)
	prefix := root + "/"
	if root == "/" {
		prefix = "/"
	}
	return resolved != root && !strings.HasPrefix(resolved, prefix)
}

// CommandStartsWithCdInto reports whether command's first top-level statement cds into directory.
func CommandStartsWithCdInto(command, directory, projectRoot string) bool {
	located := LocatedCommandSegments(command)
	if len(located) == 0 {
		return false
	}
	first := located[0]
	if first.Segment == nil || first.Segment.Program != "cd" || len(first.ShellScope) > 0 {
		return false
	}
	switch first.Terminator {
	case "&&", ";", "\n", "":
	default:
		return false
	}
	if len(first.Segment.Args) != 1 {
		return false
	}
	target := cpUnquotedWord(first.Segment.Args[0])
	return rootedPath(target, projectRoot) == rootedPath(directory, projectRoot)
}

var (
	utilValidGlobRE        = regexp.MustCompile(`^[A-Za-z0-9@*?._/()\[\]-]+$`)
	utilLeadingDotSlashRE  = regexp.MustCompile(`^(?:\.?/)+`)
	utilScopeSegmentRE     = regexp.MustCompile(`^@[^/*?\[]+$`)
	utilCommandTimeoutRE   = regexp.MustCompile(`(?i)deadline[_ ]?exceeded|timed out|timeout`)
	utilDirectoryReadErrRE = regexp.MustCompile(`(?i)EISDIR|is a directory`)
)

// IsValidGlob reports whether pattern contains only safe glob/path characters.
func IsValidGlob(pattern string) bool {
	return utilValidGlobRE.MatchString(pattern)
}

// MaxBraceGlobAlternatives caps one-level brace glob expansions.
const MaxBraceGlobAlternatives = 16

// BraceGlobHint explains the accepted brace-glob syntax in refusals.
const BraceGlobHint = "or one brace group of up to 16 comma-separated alternatives such as *.{ts,tsx}."

// ExpandBraceGlob expands one level of `{a,b}` alternatives, returning nil if invalid.
func ExpandBraceGlob(pattern string) []string {
	open := strings.IndexByte(pattern, '{')
	if open < 0 {
		if IsValidGlob(pattern) {
			return []string{pattern}
		}
		return nil
	}
	closeRel := strings.IndexByte(pattern[open+1:], '}')
	if closeRel < 0 {
		return nil
	}
	closeIdx := open + 1 + closeRel
	if nextOpen := strings.IndexByte(pattern[open+1:closeIdx], '{'); nextOpen >= 0 {
		return nil
	}
	if strings.IndexByte(pattern[closeIdx+1:], '}') >= 0 {
		return nil
	}
	alts := strings.Split(pattern[open+1:closeIdx], ",")
	if len(alts) > MaxBraceGlobAlternatives {
		return nil
	}
	expanded := make([]string, len(alts))
	prefix := pattern[:open]
	suffix := pattern[closeIdx+1:]
	for i, alt := range alts {
		if alt == "" {
			return nil
		}
		candidate := prefix + alt + suffix
		if !IsValidGlob(candidate) {
			return nil
		}
		expanded[i] = candidate
	}
	return expanded
}

func pathPatternVariants(pattern string) []string {
	rooted := utilLeadingDotSlashRE.ReplaceAllString(pattern, "")
	seen := make(map[string]bool)
	var out []string
	type item struct {
		text string
		from int
	}
	pending := []item{{text: rooted, from: 0}}
	for len(pending) > 0 {
		cur := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		rel := strings.Index(cur.text[cur.from:], "**/")
		if rel < 0 {
			if !seen[cur.text] {
				seen[cur.text] = true
				out = append(out, cur.text)
			}
			continue
		}
		at := cur.from + rel
		pending = append(pending, item{text: cur.text, from: at + 3})
		pending = append(pending, item{text: cur.text[:at] + cur.text[at+3:], from: at})
	}
	return out
}

// FindPathArgs returns `-path` predicates (ORed in escaped parens when multiple) for find(1).
func FindPathArgs(pattern string) string {
	variants := pathPatternVariants(pattern)
	parts := make([]string, len(variants))
	for i, v := range variants {
		parts[i] = "-path " + ShellQuote("*/"+v)
	}
	if len(parts) == 1 {
		return parts[0]
	}
	return `\( ` + strings.Join(parts, " -o ") + ` \)`
}

// FindPatternArgs returns `-name` for bare patterns and `-path` predicates for slash patterns.
func FindPatternArgs(pattern string) string {
	if !strings.Contains(pattern, "/") {
		return "-name " + ShellQuote(pattern)
	}
	return FindPathArgs(pattern)
}

// LiteralDirPrefix extracts a literal multi-segment directory prefix before the first glob char
// (or a single npm `@scope` segment directly inside a `node_modules` root), or "".
func LiteralDirPrefix(pattern string, root ...string) string {
	stripped := utilLeadingDotSlashRE.ReplaceAllString(pattern, "")
	firstGlob := strings.IndexAny(stripped, "?*[")
	if firstGlob < 0 {
		return ""
	}
	at := strings.LastIndexByte(stripped[:firstGlob], '/')
	if at <= 0 {
		return ""
	}
	prefix := stripped[:at]
	if strings.Contains(prefix, "/") {
		return prefix
	}
	if len(root) == 0 || !utilScopeSegmentRE.MatchString(prefix) {
		return ""
	}
	cleanRoot := strings.TrimRight(root[0], "/")
	rootName := cleanRoot
	if idx := strings.LastIndexByte(cleanRoot, '/'); idx >= 0 {
		rootName = cleanRoot[idx+1:]
	}
	if rootName == "node_modules" {
		return prefix
	}
	return ""
}

// IsCommandTimeout reports whether err reads as a sandbox/command deadline timeout.
func IsCommandTimeout(err error) bool {
	if err == nil {
		return false
	}
	return utilCommandTimeoutRE.MatchString(err.Error())
}

// SearchTimeoutError formats the actionable timeout error for find_files/search_files.
func SearchTimeoutError(tool, searched, pattern string, seconds int, hint string) string {
	return fmt.Sprintf(
		`%s timed out after %ds searching %s for "%s" — the sandbox stopped the command at its deadline, so there is no result (this is not an empty directory). %s`,
		tool, seconds, searched, pattern, hint,
	)
}

// PathArgError returns an actionable error when path is not a non-empty string, or "".
func PathArgError(path any, tool string) string {
	s, ok := path.(string)
	if !ok || strings.TrimSpace(s) == "" {
		return fmt.Sprintf(`%s requires a non-empty "path" argument (a file path relative to the project root, e.g. "api/src/handlers/index.ts").`, tool)
	}
	return ""
}

// EmptyCallError returns a truncation error when a tool call arrived with no arguments, or "".
func EmptyCallError(input map[string]any, tool string) string {
	if len(input) == 0 {
		return fmt.Sprintf("%s arrived with no arguments at all — the call was cut short, usually a truncated response. Send the whole call again.", tool)
	}
	return ""
}

// DirectoryReadHint returns an actionable list_files hint when a read/edit targeted a directory.
func DirectoryReadHint(message, path string) string {
	if utilDirectoryReadErrRE.MatchString(message) {
		return fmt.Sprintf("%s is a directory, not a file. Use list_files to see its contents, then read_file a specific file inside it.", path)
	}
	return ""
}

// ── Limits, line slicing, HTML outlining, truncation ─────────────────────────

const (
	MaxReadSize             = 5 * 1024 * 1024
	MaxWriteSize            = 10 * 1024 * 1024
	MaxOutputSize           = 100 * 1024
	MaxSearchContextLines   = 40
	MaxBatchReadFiles       = 25
	MaxReadCallChars        = 60_000
	ReadResultEnvelopeChars = 1_000
	MaxReadReturnChars      = MaxReadCallChars - ReadResultEnvelopeChars
	SmallFileWholeChars     = MaxReadReturnChars
	MaxHTMLInlineChars      = 16 * 1024
	MaxHTMLOutlineLines     = 200
	maxHTMLOutlineLineChars = 200
	MaxSearchResults        = 50
	MaxFindResults          = 100
)

// DefaultSearchExcludedDirs is the default directory exclusion set for search_files/find_files.
var DefaultSearchExcludedDirs = []string{
	"node_modules",
	"bower_components",
	".git",
	".svn",
	".hg",
	"CVS",
	"dist",
	".next",
	".vite",
	"molecule",
}

// LineWindowResult is returned by SliceLines.
type LineWindowResult struct {
	Text       string `json:"text"`
	Offset     int    `json:"offset"`
	Lines      int    `json:"lines"`
	TotalLines int    `json:"totalLines"`
	Truncated  bool   `json:"truncated"`
}

// SliceLines returns a 1-based line window (negative offset counts from end), or nil when neither is set.
func SliceLines(content string, offset, limit *float64) *LineWindowResult {
	hasOffset := offset != nil && !math.IsNaN(*offset) && !math.IsInf(*offset, 0) && *offset != 0
	hasLimit := limit != nil && !math.IsNaN(*limit) && !math.IsInf(*limit, 0) && *limit > 0
	if !hasOffset && !hasLimit {
		return nil
	}
	all := strings.Split(content, "\n")
	totalLines := len(all)
	start := 1
	if hasOffset {
		truncOff := int(math.Trunc(*offset))
		if truncOff < 0 {
			start = max(1, totalLines+truncOff+1)
		} else {
			start = min(truncOff, totalLines)
		}
	}
	lim := totalLines - start + 1
	if hasLimit {
		lim = int(math.Trunc(*limit))
	}
	end := min(totalLines, start-1+lim)
	picked := all[start-1 : end]
	return &LineWindowResult{
		Text:       strings.Join(picked, "\n"),
		Offset:     start,
		Lines:      len(picked),
		TotalLines: totalLines,
		Truncated:  start > 1 || start-1+len(picked) < totalLines,
	}
}

// SerializedChars returns the JSON-encoded string length of text excluding surrounding quotes.
func SerializedChars(text string) int {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(text); err != nil {
		return len(text)
	}
	// Encode adds trailing newline + 2 surrounding quotes.
	return max(0, buf.Len()-3)
}

// LinesWithinSerialized returns how many leading lines fit within chars serialized characters (at least 1).
func LinesWithinSerialized(content string, chars int) int {
	used := 0
	lines := 0
	for _, line := range strings.Split(content, "\n") {
		used += SerializedChars(line) + 2
		if used > chars && lines > 0 {
			break
		}
		lines++
	}
	return max(1, lines)
}

var utilLooksLikeHTMLRE = regexp.MustCompile(`(?i)^\s*(?:<!doctype\s+html|<html[\s>])`)

// LooksLikeHTML reports whether text starts with an HTML doctype or <html> root tag.
func LooksLikeHTML(text string) bool {
	return utilLooksLikeHTMLRE.MatchString(text)
}

// HTMLOutline returns a navigable tag outline for an HTML document, or "" if text is not HTML.
func HTMLOutline(text string, label ...string) string {
	if !LooksLikeHTML(text) {
		return ""
	}
	docLabel := "document"
	if len(label) > 0 && label[0] != "" {
		docLabel = label[0]
	}
	formatSize := func(chars int) string {
		if chars >= 1024 {
			return fmt.Sprintf("%d KB", int(math.Round(float64(chars)/1024.0)))
		}
		if chars == 1 {
			return "1 char"
		}
		return fmt.Sprintf("%d chars", chars)
	}
	lines := strings.Split(text, "\n")
	var out []string
	skipped := 0
	skippedChars := 0
	truncated := false
	flushSkipped := func() {
		if skipped == 0 {
			return
		}
		plural := "s"
		if skipped == 1 {
			plural = ""
		}
		out = append(out, fmt.Sprintf("        … %d more line%s (%s) …", skipped, plural, formatSize(skippedChars)))
		skipped = 0
		skippedChars = 0
	}
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && strings.HasPrefix(trimmed, "<") {
			if len(out) >= MaxHTMLOutlineLines {
				truncated = true
				break
			}
			flushSkipped()
			shown := trimmed
			if len(trimmed) > maxHTMLOutlineLineChars {
				shown = fmt.Sprintf("%s… (%d chars on this line)", trimUTF8(trimmed, maxHTMLOutlineLineChars), len(trimmed))
			}
			out = append(out, fmt.Sprintf("%6d  %s", i+1, shown))
		} else {
			skipped++
			skippedChars += len(line) + 1
		}
	}
	flushSkipped()
	header := fmt.Sprintf(
		"OUTLINE of %s — %s, %d lines. Its tags and the tags that open each section, one line each; tag bodies (CSS, JS, text) are not shown.",
		docLabel, formatSize(len(text)), len(lines),
	)
	if truncated {
		header += fmt.Sprintf(" (Outline capped at %d lines.)", MaxHTMLOutlineLines)
	}
	return header + "\n\n" + strings.Join(out, "\n")
}

// Truncate truncates s to maxLength bytes with a trailing truncation notice.
func Truncate(s string, maxLength int) string {
	if len(s) <= maxLength {
		return s
	}
	return trimUTF8(s, maxLength) + "\n\n... (truncated)"
}

var (
	utilRunTallyLineRE   = regexp.MustCompile(`(?m)^\s*\d+ (?:failed|passed|flaky|skipped|did not run|interrupted)\b[^\n]{0,40}$`)
	utilFailureTallyStop = regexp.MustCompile(`^\s*\d+ (?:passed|failed|flaky|skipped|did not run)\b`)
	utilANSIEscapeRE     = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)
	utilFailHdrPrefixRE  = regexp.MustCompile(`^\s*\d+\)\s+(?:\[[^\]\n]*\]\s*›\s*)?`)
	utilFailNumPrefixRE  = regexp.MustCompile(`^\s*\d+\)\s*`)
	utilRetryStartRE     = regexp.MustCompile(`^\s*Retry #\d+\b`)
)

func matchFailureBlockHeader(line string) (string, bool) {
	loc := utilFailHdrPrefixRE.FindStringIndex(line)
	if loc == nil {
		return "", false
	}
	rest := line[loc[1]:]
	if !strings.Contains(rest, "›") {
		return "", false
	}
	trimmed := strings.TrimRight(rest, " \t\r─")
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

// FailureBlocks extracts numbered Playwright failure blocks, merging retry sections
// under the original test identity.
func FailureBlocks(s string) []string {
	clean := StripControlChars(utilANSIEscapeRE.ReplaceAllString(s, ""))
	lines := strings.Split(clean, "\n")
	var blocks []string
	var current []string
	flush := func() {
		if len(current) > 0 {
			blocks = append(blocks, strings.TrimRight(strings.Join(current, "\n"), " \t\r\n"))
			current = nil
		}
	}
	for _, line := range lines {
		if _, ok := matchFailureBlockHeader(line); ok {
			flush()
			current = []string{line}
		} else if len(current) > 0 {
			if utilFailureTallyStop.MatchString(line) {
				flush()
			} else {
				current = append(current, line)
			}
		}
	}
	flush()

	var merged []string
	tests := make(map[string]int)
	for _, block := range blocks {
		nl := strings.IndexByte(block, '\n')
		header := block
		if nl >= 0 {
			header = block[:nl]
		}
		identity := strings.TrimRight(utilFailNumPrefixRE.ReplaceAllString(header, ""), " \t\r─")
		if prevIdx, exists := tests[identity]; exists && nl >= 0 && utilRetryStartRE.MatchString(block[nl+1:]) {
			merged[prevIdx] += block[nl:]
		} else {
			tests[identity] = len(merged)
			merged = append(merged, block)
		}
	}
	return merged
}

func withRunTally(original, cut string) string {
	var lost []string
	for _, m := range utilRunTallyLineRE.FindAllString(original, -1) {
		line := strings.TrimSpace(m)
		if !strings.Contains(cut, line) {
			lost = append(lost, line)
		}
	}
	if len(lost) == 0 {
		return cut
	}
	return cut + "\n[run tally] " + strings.Join(lost, " · ")
}

func truncateMiddleBody(s string, maxLength int) string {
	const noticeReserve = 140
	failures := FailureBlocks(s)
	if maxLength <= noticeReserve && len(failures) == 0 {
		return trimUTF8(s, maxLength)
	}
	budget := max(0, maxLength-noticeReserve)
	if len(failures) > 0 {
		headLen := min(400, budget/10)
		tailLen := min(600, budget/10)
		names := make([]string, len(failures))
		namesLen := 0
		for i, block := range failures {
			if nl := strings.IndexByte(block, '\n'); nl >= 0 {
				names[i] = block[:nl]
			} else {
				names[i] = block
			}
			namesLen += len(names[i])
		}
		if len(names) > 1 {
			namesLen += len(names) - 1
		}
		room := max(0, budget-headLen-tailLen-namesLen-len(failures))
		kept := make([]string, 0, len(failures))
		detailed := 0
		for i, block := range failures {
			nl := strings.IndexByte(block, '\n')
			body := ""
			if nl >= 0 {
				body = strings.TrimRight(block[nl+1:], " \t\r\n")
			}
			details := ""
			if body != "" && room >= 200 {
				details = BoundedFailureText(body, min(1500, room))
			}
			if details != "" {
				kept = append(kept, names[i]+"\n"+details)
				detailed++
				room -= len(details)
			} else {
				kept = append(kept, names[i])
			}
		}
		left := len(failures) - detailed
		leftSuffix := ""
		if left > 0 {
			leftSuffix = fmt.Sprintf(", %d with details omitted", left)
		}
		tailStart := max(0, len(s)-tailLen)
		return fmt.Sprintf(
			"%s\n\n... [middle truncated — progress lines left out; all %d failure blocks named%s] ...\n\n%s\n\n%s",
			trimUTF8(s, headLen), len(failures), leftSuffix, strings.Join(kept, "\n"), s[tailStart:],
		)
	}
	headLen := int(float64(budget) * 0.4)
	tailLen := budget - headLen
	omitted := len(s) - headLen - tailLen
	tailStart := max(0, len(s)-tailLen)
	return fmt.Sprintf(
		"%s\n\n... [middle truncated — %d chars omitted; the head AND the tail are shown, a failing command's error is usually near the end] ...\n\n%s",
		trimUTF8(s, headLen), omitted, s[tailStart:],
	)
}

// TruncateMiddle keeps head, tail, failure blocks, and run tallies while eliding the middle.
func TruncateMiddle(s string, maxLength int) string {
	if len(s) <= maxLength {
		return s
	}
	inner := max(maxLength/2, maxLength-200)
	return withRunTally(s, truncateMiddleBody(s, inner))
}

// ── Whitespace-tolerant replace & parse checks ────────────────────────────────

var (
	utilNormPunctRE      = regexp.MustCompile(`\s*([,;:{}()\[\]=<>.])\s*`)
	utilNormSpaceRE      = regexp.MustCompile(`\s+`)
	utilParseCheckableRE = regexp.MustCompile(`\.(m?js|cjs|jsx|ts|tsx|mts|cts|json)$`)
	utilTSConfigRE       = regexp.MustCompile(`^(?:ts|js)config(?:\.[^/\\]+)?\.json$`)
	utilJSExtRE          = regexp.MustCompile(`\.(m?js|cjs)$`)
	utilTSXExtRE         = regexp.MustCompile(`\.tsx?$`)
	utilMissingParserRE  = regexp.MustCompile(`(?i)Cannot find module|not found`)
)

// WhitespaceTolerantReplace replaces a unique contiguous line run matching oldString
// under whitespace/punctuation-spacing normalization, returning ("", false) if 0 or >1 match.
func WhitespaceTolerantReplace(content, oldString, newString string) (string, bool) {
	norm := func(s string) string {
		s = utilNormPunctRE.ReplaceAllString(s, "$1")
		s = utilNormSpaceRE.ReplaceAllString(s, " ")
		return strings.TrimSpace(s)
	}
	fileLines := strings.Split(content, "\n")
	oldLines := strings.Split(oldString, "\n")
	normOld := make([]string, len(oldLines))
	allBlank := true
	for i, l := range oldLines {
		normOld[i] = norm(l)
		if normOld[i] != "" {
			allBlank = false
		}
	}
	if len(normOld) == 0 || allBlank {
		return "", false
	}
	matchStart := -1
	for i := 0; i+len(normOld) <= len(fileLines); i++ {
		ok := true
		for j := 0; j < len(normOld); j++ {
			if norm(fileLines[i+j]) != normOld[j] {
				ok = false
				break
			}
		}
		if ok {
			if matchStart >= 0 {
				return "", false
			}
			matchStart = i
		}
	}
	if matchStart < 0 {
		return "", false
	}
	outLines := make([]string, 0, len(fileLines)-len(normOld)+1)
	outLines = append(outLines, fileLines[:matchStart]...)
	outLines = append(outLines, newString)
	outLines = append(outLines, fileLines[matchStart+len(normOld):]...)
	return strings.Join(outLines, "\n"), true
}

// ParseCheckable reports whether path has a file extension supported by ParseCheckCommand.
func ParseCheckable(path string) bool {
	return utilParseCheckableRE.MatchString(path)
}

// SameModuleMark is the stdout prefix emitted when same-stem siblings exist beside a TS/JS file.
const SameModuleMark = "MOL_SAME_MODULE "

const sameModuleProbe = `try{const x=['.ts','.tsx','.js','.jsx'];` +
	`const ext=(f)=>f.slice(f.lastIndexOf('.'));const stem=(f)=>f.slice(0,f.lastIndexOf('.'));` +
	`const i=p.lastIndexOf('/');const b=p.slice(i+1);if(x.includes(ext(b))){` +
	`const s=require('fs').readdirSync(i<0?'.':p.slice(0,i)||'/')` +
	`.filter((f)=>f!==b&&x.includes(ext(f))&&stem(f)===stem(b)).sort();` +
	`if(s.length)console.log('` + SameModuleMark + `'+JSON.stringify(s))}}catch(_error){}`

// SameModuleNote returns a note when sibling files in the same folder shadow the written module, or "".
func SameModuleNote(path, stdout string) string {
	var markLine string
	for _, line := range strings.Split(stdout, "\n") {
		if strings.HasPrefix(line, SameModuleMark) {
			markLine = line
			break
		}
	}
	if markLine == "" {
		return ""
	}
	var others []string
	if json.Unmarshal([]byte(markLine[len(SameModuleMark):]), &others) != nil || len(others) == 0 {
		return ""
	}
	name := path[strings.LastIndexByte(path, '/')+1:]
	dot := strings.LastIndexByte(name, '.')
	stem := name
	if dot >= 0 {
		stem = name[:dot]
	}
	quoted := make([]string, len(others))
	allTS := utilTSXExtRE.MatchString(name)
	for i, o := range others {
		quoted[i] = "`" + o + "`"
		if !utilTSXExtRE.MatchString(o) {
			allTS = false
		}
	}
	listed := strings.Join(quoted, " and ")
	verb := "answer"
	if len(others) == 1 {
		verb = "answers"
	}
	specifier := fmt.Sprintf("`./%s.js`", stem)
	if !allTS {
		return fmt.Sprintf(
			"%s in this folder also %s the import %s, and the type-checker and the bundler can load different ones of these files. Keep one and delete the others.",
			listed, verb, specifier,
		)
	}
	loaded := stem + ".ts"
	if name == loaded {
		return fmt.Sprintf(
			"%s in this folder also %s the import %s. TypeScript and Vite load this file (`%s`), so %s never runs, but it is still type-checked and shipped. If this file replaces it, delete %s.",
			listed, verb, specifier, loaded, listed, listed,
		)
	}
	return fmt.Sprintf(
		"`%s` in this folder also answers the import %s, and TypeScript and Vite load `%s`, so the code in this file never runs. Put it in `%s`, or delete `%s` if this file replaces it.",
		loaded, specifier, loaded, loaded, loaded,
	)
}

// ParseCheckCommand returns a fast syntax-check shell command for JS/TS/JSON/tsconfig files, or "".
func ParseCheckCommand(path string) string {
	if !ParseCheckable(path) {
		return ""
	}
	q := ShellQuote(path)
	if utilJSExtRE.MatchString(path) {
		return "node --check " + q
	}
	base := path[strings.LastIndexByte(path, '/')+1:]
	if utilTSConfigRE.MatchString(base) {
		return `node -e "const p=process.argv[1];const src=require('fs').readFileSync(p,'utf8');` +
			`const ts=require('typescript');const r=ts.parseConfigFileTextToJson(p,src);` +
			`if(r.error){const d=r.error;const at=d.start||0;const before=src.slice(0,at);` +
			`const nl=String.fromCharCode(10);const lines=src.split(nl);` +
			`const line=before.split(nl).length;const col=at-before.lastIndexOf(nl);` +
			`const shown=(lines[line-1]||'').slice(0,240);` +
			`console.error(line+':'+col+': '+ts.flattenDiagnosticMessageText(d.messageText,' ')+nl+shown+nl+' '.repeat(Math.min(col-1,240))+'^');process.exit(1)}" ` + q
	}
	if strings.HasSuffix(path, ".json") {
		return `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" ` + q
	}
	return `node -e "const p=process.argv[1];const src=require('fs').readFileSync(p,'utf8');` +
		sameModuleProbe +
		`try{require('esbuild').transformSync(src,{loader:p.endsWith('x')?'tsx':'ts',logLevel:'silent'})}` +
		`catch(e){const m=(e.errors||[])[0];if(!m||!m.location)throw e;const l=m.location;` +
		`console.error(l.line+':'+(l.column+1)+': '+m.text+String.fromCharCode(10)+l.lineText.slice(0,240)+String.fromCharCode(10)+' '.repeat(Math.min(l.column,240))+'^');process.exit(1)}" ` + q
}

// ParseCheckProblem returns the syntax error text from a failed parse check, or "" if clean or parser missing.
func ParseCheckProblem(result ExecResult) string {
	if result.ExitCode == 0 {
		return ""
	}
	text := strings.TrimSpace(result.Stderr)
	if text == "" {
		text = strings.TrimSpace(result.Stdout)
	}
	if text == "" {
		return ""
	}
	if utilMissingParserRE.MatchString(text) && !strings.Contains(text, "SyntaxError") {
		return ""
	}
	if len(text) > 1200 {
		return trimUTF8(text, 1200)
	}
	return text
}

// FusedLineResult identifies a line fused by a replacement that dropped a trailing newline.
type FusedLineResult struct {
	Line int    `json:"line"`
	Text string `json:"text"`
}

// FusedLine checks whether newString in content is immediately followed on the same line by more text.
func FusedLine(content, newString string) *FusedLineResult {
	if newString == "" {
		return nil
	}
	offset := 0
	for offset <= len(content)-len(newString) {
		rel := strings.Index(content[offset:], newString)
		if rel < 0 {
			break
		}
		at := offset + rel
		endsAt := at + len(newString)
		if endsAt >= len(content) || content[endsAt] == '\n' {
			offset = at + 1
			continue
		}
		lineStart := strings.LastIndexByte(content[:at], '\n') + 1
		lineEnd := len(content)
		if nlRel := strings.IndexByte(content[endsAt:], '\n'); nlRel >= 0 {
			lineEnd = endsAt + nlRel
		}
		lineNum := strings.Count(content[:lineStart], "\n") + 1
		return &FusedLineResult{
			Line: lineNum,
			Text: content[lineStart:lineEnd],
		}
	}
	return nil
}
