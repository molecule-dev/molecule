package aitools

import (
	"context"
	"net/url"
	posixpath "path"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// WithoutHeredocs removes heredoc bodies while preserving headers (`cat > run.sh <<'EOF'\n...\nEOF` -> `cat > run.sh  `).
func WithoutHeredocs(command string) string {
	if !strings.Contains(command, "<<") {
		return command
	}
	var out strings.Builder
	i := 0
	for i < len(command) {
		rel := strings.Index(command[i:], "<<")
		if rel < 0 {
			out.WriteString(command[i:])
			break
		}
		start := i + rel
		at := start + 2
		if at < len(command) && command[at] == '-' {
			at++
		}
		for at < len(command) && isASCIIWhitespace(command[at]) {
			at++
		}
		var quote byte
		if at < len(command) && (command[at] == '\'' || command[at] == '"') {
			quote = command[at]
			at++
		}
		wStart := at
		for at < len(command) && isWordCharByte(command[at]) {
			at++
		}
		delim := command[wStart:at]
		if delim == "" {
			out.WriteString(command[i : start+2])
			i = start + 2
			continue
		}
		if quote != 0 {
			if at >= len(command) || command[at] != quote {
				out.WriteString(command[i : start+2])
				i = start + 2
				continue
			}
			at++
		}
		// Search lazily for \n\s*<delim>\b
		foundEnd := -1
		scan := at
		for scan < len(command) {
			nlRel := strings.IndexByte(command[scan:], '\n')
			if nlRel < 0 {
				break
			}
			pos := scan + nlRel + 1
			for pos < len(command) && isASCIIWhitespace(command[pos]) {
				pos++
			}
			if strings.HasPrefix(command[pos:], delim) {
				afterDelim := pos + len(delim)
				if afterDelim >= len(command) || !isWordCharByte(command[afterDelim]) {
					foundEnd = afterDelim
					break
				}
			}
			scan = scan + nlRel + 1
		}
		if foundEnd < 0 {
			out.WriteString(command[i : start+2])
			i = start + 2
			continue
		}
		out.WriteString(command[i:start])
		out.WriteByte(' ')
		i = foundEnd
	}
	return out.String()
}

func isWordCharByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

var (
	suiteNamedTargetRE      = regexp.MustCompile(`(?i)(?:\b(?:HOST|BASE_URL|PLAYWRIGHT_BASE_URL|E2E_BASE_URL)|--variable\s+host)\s*=\s*['"]?([^\s'"|;&]+)`)
	suiteBareURLRE          = regexp.MustCompile(`(?i)https?://[^\s'"|;&]+`)
	suiteSchemeRE           = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*://`)
	suiteLocalhostRE        = regexp.MustCompile(`^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|\[::1\])$`)
	suiteNamesConfigRE      = regexp.MustCompile(`(?:^|\s)(?:-c|--config)(?:\s+|=)`)
	suiteFileRedirectRE     = regexp.MustCompile(`(^|\s)(&>>?|1?>>?)(\s*)(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))`)
	suiteDeviceTargetRE     = regexp.MustCompile(`^/dev/`)
	suiteArgumentWordRE     = regexp.MustCompile(`"(?:\\.|[^"\\])*"|'[^']*'|\S+`)
	suiteGrepShortPatFlagRE = regexp.MustCompile(`^(?:--(?:regexp|file)=|-[ef].)`)
	suiteGrepInvertFlagRE   = regexp.MustCompile(`--grep-invert\b`)
	suiteRetriesFlagRE      = regexp.MustCompile(`\s*--retries(?:[= ]\d+)?`)
	suiteEnvWordRE          = regexp.MustCompile(`(^|[\s;&|(])(?:export[ \t]+|env[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s;&|]+)`)
	suiteLiteralDirRE       = regexp.MustCompile(`^[A-Za-z0-9_./+-]+$`)
	suiteLocationLineRE     = regexp.MustCompile(`^(.*?)(:\d+(?::\d+)?)$`)
	suiteLeadingDotsRE      = regexp.MustCompile(`^(?:\.{1,2}/)+`)
	suiteDotRelSelectionRE  = regexp.MustCompile(`^(?:\.\.?/)+[A-Za-z0-9_./+@-]*$`)
	suitePlaywrightRunRE    = regexp.MustCompile(`^(?:@playwright/test|playwright)(?:@\S+)?\s+test(?:\s|$)`)
	suiteNamedSelectionRE   = regexp.MustCompile(`\.(?:spec|test)\.[cm]?[jt]sx?\b|\.[cm]?[jt]sx?:\d+`)
	suiteFilteredSelectRE   = regexp.MustCompile(`(?:^|\s)(?:-g|--grep|--grep-invert|-G|--last-failed|--only-changed)\b`)
	suiteGrepInvertValRE    = regexp.MustCompile(`(?:^|[\s;&|(])(?:--grep-invert|-G)(?:=|\s+)(?:'([^']*)'|"([^"]*)"|([^\s;&|]+))`)
	suiteMaxFailuresHeadRE  = regexp.MustCompile(`(?:^|[\s;&|(])--max-failures`)
	suiteMaxFailuresValRE   = regexp.MustCompile(`(?:^|[\s;&|(])--max-failures(?:=|\s+)(['"]?)(\d[\d_]*)`)
	suiteWhitespaceRunRE    = regexp.MustCompile(`\s+`)
	suiteNonSpaceWordRE     = regexp.MustCompile(`\S+`)
)

// SuiteCommandTarget returns a comparable target key for the server a suite command
// points at (`local` for localhost or unset, otherwise normalized `host` or `host:port`).
func SuiteCommandTarget(command string) string {
	text := WithoutHeredocs(LogicalCommandText(command))
	named := ""
	if m := suiteNamedTargetRE.FindStringSubmatch(text); m != nil {
		named = m[1]
	} else if m := suiteBareURLRE.FindString(text); m != "" {
		named = m
	}
	if named == "" {
		return "local"
	}
	value := strings.TrimSpace(named)
	rawURL := value
	if !suiteSchemeRE.MatchString(rawURL) {
		rawURL = "http://" + rawURL
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" {
		return strings.ToLower(value)
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return strings.ToLower(value)
	}
	if !suiteLocalhostRE.MatchString(host) {
		if port := parsed.Port(); port != "" {
			return host + ":" + port
		}
		return host
	}
	return "local"
}

// PlaywrightCommandTarget returns the target key of the actual Playwright invocation,
// including inherited assignments/exports in its shell scope.
func PlaywrightCommandTarget(command string, last ...bool) string {
	useLast := len(last) > 0 && last[0]
	steps := LocatedCommandSegments(command)
	var runnerIndices []int
	for idx, step := range steps {
		if step.Segment != nil && step.Segment.Program == "playwright" && len(step.Segment.Args) > 0 && step.Segment.Args[0] == "test" {
			runnerIndices = append(runnerIndices, idx)
		}
	}
	if len(runnerIndices) == 0 {
		return SuiteCommandTarget(command)
	}
	runnerIdx := runnerIndices[0]
	if useLast {
		runnerIdx = runnerIndices[len(runnerIndices)-1]
	}
	runner := steps[runnerIdx]
	var inherited []string
	for i := runnerIdx - 1; i >= 0; i-- {
		step := steps[i]
		if len(step.ShellScope) > len(runner.ShellScope) {
			continue
		}
		sameScope := true
		for j, sc := range step.ShellScope {
			if runner.ShellScope[j] != sc {
				sameScope = false
				break
			}
		}
		if !sameScope {
			continue
		}
		if step.Segment == nil || step.Segment.Program == "export" {
			if step.Segment != nil {
				inherited = append(inherited, step.Segment.Text)
			} else {
				inherited = append(inherited, strings.Join(step.Assignments, " "))
			}
		}
	}
	prefix := strings.Join(runner.Assignments, " ")
	if runner.Start != nil && runner.ProgramOffset != nil {
		prefix = command[*runner.Start:*runner.ProgramOffset]
	}
	parts := make([]string, 0, 1+len(inherited))
	parts = append(parts, prefix)
	parts = append(parts, inherited...)
	return SuiteCommandTarget(strings.Join(parts, "; "))
}

// NamesSuiteConfig reports whether a Playwright statement already specifies `-c` or `--config`.
func NamesSuiteConfig(command string) bool {
	return suiteNamesConfigRE.MatchString(command)
}

type suitePlaywrightSpan struct {
	start       int
	end         int
	afterRunner int
}

func suitePlaywrightStatement(command string) *suitePlaywrightSpan {
	for _, located := range LocatedCommandSegments(command) {
		seg := located.Segment
		if seg == nil || !suitePlaywrightRunRE.MatchString(seg.Text) {
			continue
		}
		if located.Start == nil || located.End == nil || located.ProgramOffset == nil {
			return nil
		}
		sub := command[*located.ProgramOffset:]
		words := suiteNonSpaceWordRE.FindAllStringIndex(sub, 2)
		if len(words) < 2 {
			return nil
		}
		return &suitePlaywrightSpan{
			start:       *located.Start,
			end:         *located.End,
			afterRunner: *located.ProgramOffset + words[1][1],
		}
	}
	return nil
}

// WithSuiteConfig inserts `--config <config>` into the Playwright invocation when absent.
func WithSuiteConfig(command, config string) string {
	if config == "" {
		return command
	}
	run := suitePlaywrightStatement(command)
	if run == nil {
		return command
	}
	if NamesSuiteConfig(command[run.start:run.end]) {
		return command
	}
	return command[:run.afterRunner] + " --config " + ShellQuote(config) + command[run.afterRunner:]
}

type suiteSpan struct{ start, end int }
type suiteTextEdit struct {
	start int
	end   int
	text  string
}

func suiteWordSpans(command string) []suiteSpan {
	matches := suiteArgumentWordRE.FindAllStringIndex(command, -1)
	out := make([]suiteSpan, len(matches))
	for i, m := range matches {
		out[i] = suiteSpan{start: m[0], end: m[1]}
	}
	return out
}

func suiteInsideWord(at int, words []suiteSpan) bool {
	for _, w := range words {
		if at > w.start && at < w.end {
			return true
		}
	}
	return false
}

func suiteApplyTextEdits(command string, edits []suiteTextEdit) string {
	sorted := append([]suiteTextEdit{}, edits...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].start > sorted[j].start })
	out := command
	for _, e := range sorted {
		out = out[:e.start] + e.text + out[e.end:]
	}
	return out
}

func suiteFreshRedirectEdits(statement string, offset int, words []suiteSpan, fresh map[string]string) []suiteTextEdit {
	var edits []suiteTextEdit
	for _, m := range suiteFileRedirectRE.FindAllStringSubmatchIndex(statement, -1) {
		before := statement[m[2]:m[3]]
		op := statement[m[4]:m[5]]
		space := statement[m[6]:m[7]]
		quoted := false
		target := ""
		if m[8] >= 0 {
			target = statement[m[8]:m[9]]
			quoted = true
		} else if m[10] >= 0 {
			target = statement[m[10]:m[11]]
			quoted = true
		} else if m[12] >= 0 {
			target = statement[m[12]:m[13]]
		}
		if suiteInsideWord(offset+m[0]+len(before), words) {
			continue
		}
		if target == "" || suiteDeviceTargetRE.MatchString(target) {
			continue
		}
		if strings.HasPrefix(target, "&") || strings.HasPrefix(target, "(") || cpDigitsRE.MatchString(target) {
			continue
		}
		qOff := 0
		if quoted {
			qOff = 1
		}
		start := offset + m[0] + len(before) + len(op) + len(space) + qOff
		rewritten := target + ".rerun.log"
		fresh[target] = rewritten
		edits = append(edits, suiteTextEdit{start: start, end: start + len(target), text: rewritten})
	}
	return edits
}

func suiteFreshTeeEdits(statement string, offset int, fresh map[string]string) []suiteTextEdit {
	matches := suiteArgumentWordRE.FindAllStringIndex(statement, -1)
	type wordPos struct {
		text  string
		start int
	}
	words := make([]wordPos, len(matches))
	for i, m := range matches {
		words[i] = wordPos{text: statement[m[0]:m[1]], start: offset + m[0]}
	}
	programIdx := -1
	for i, w := range words {
		clean := strings.TrimRight(cpUnquoted(w.text), "/")
		if idx := strings.LastIndexByte(clean, '/'); idx >= 0 {
			clean = clean[idx+1:]
		}
		if clean == "tee" {
			programIdx = i
			break
		}
	}
	if programIdx < 0 {
		return nil
	}
	var edits []suiteTextEdit
	for _, w := range words[programIdx+1:] {
		bare := cpUnquoted(w.text)
		if bare == "" || strings.HasPrefix(bare, "-") || suiteDeviceTargetRE.MatchString(bare) {
			continue
		}
		qOff := 0
		if len(w.text) > 0 && (w.text[0] == '\'' || w.text[0] == '"') {
			qOff = 1
		}
		rewritten := bare + ".rerun.log"
		fresh[bare] = rewritten
		edits = append(edits, suiteTextEdit{
			start: w.start + qOff,
			end:   w.start + len(w.text) - qOff,
			text:  rewritten,
		})
	}
	return edits
}

type suiteRunnerOutputStmt struct {
	start int
	end   int
	tee   bool
}

func suiteRunnerOutputStatements(command string) []suiteRunnerOutputStmt {
	located := LocatedCommandSegments(command)
	at := -1
	for i, entry := range located {
		if entry.Segment != nil && suitePlaywrightRunRE.MatchString(entry.Segment.Text) {
			at = i
			break
		}
	}
	if at < 0 {
		return nil
	}
	place := func(entry LocatedCommandSegment, tee bool) *suiteRunnerOutputStmt {
		if entry.Start == nil || entry.End == nil {
			return nil
		}
		end := *entry.End
		if b := StatementBoundary(command, *entry.Start, *entry.End); b != nil {
			end = b.TextEnd
		}
		return &suiteRunnerOutputStmt{start: *entry.Start, end: end, tee: tee}
	}
	first := place(located[at], false)
	if first == nil {
		return nil
	}
	stmts := []suiteRunnerOutputStmt{*first}
	for i := at + 1; i < len(located); i++ {
		entry := located[i]
		if entry.Separator != "|" {
			break
		}
		isTee := entry.Segment != nil && entry.Segment.Program == "tee"
		if st := place(entry, isTee); st != nil {
			stmts = append(stmts, *st)
		}
	}
	return stmts
}

var (
	suiteFileReaders      = map[string]bool{"cat": true, "head": true, "tail": true}
	suiteGrepReaders      = map[string]bool{"egrep": true, "fgrep": true, "grep": true}
	suiteGrepPatternFlags = map[string]bool{"-e": true, "--regexp": true, "-f": true, "--file": true}
)

func suiteFreshReportReadEdits(command string, statements []suiteRunnerOutputStmt, fresh map[string]string) []suiteTextEdit {
	if len(fresh) == 0 {
		return nil
	}
	after := 0
	for _, st := range statements {
		if st.end > after {
			after = st.end
		}
	}
	var edits []suiteTextEdit
	for _, entry := range LocatedCommandSegments(command) {
		if entry.Segment == nil || entry.Start == nil || entry.End == nil || entry.ProgramOffset == nil {
			continue
		}
		if *entry.Start < after {
			continue
		}
		allFiles := suiteFileReaders[entry.Segment.Program]
		isGrep := suiteGrepReaders[entry.Segment.Program]
		if !allFiles && !isGrep {
			continue
		}
		text := command[*entry.Start:*entry.End]
		matches := suiteArgumentWordRE.FindAllStringIndex(text, -1)
		type wordPos struct {
			text  string
			start int
		}
		words := make([]wordPos, len(matches))
		programIdx := -1
		for i, m := range matches {
			pos := *entry.Start + m[0]
			words[i] = wordPos{text: text[m[0]:m[1]], start: pos}
			if pos == *entry.ProgramOffset {
				programIdx = i
			}
		}
		if programIdx < 0 {
			continue
		}
		patternPending := isGrep
		for i := programIdx + 1; i < len(words); i++ {
			w := words[i]
			if cpRedirectOperatorRE.MatchString(w.text) {
				i++
				continue
			}
			if cpRedirectWordRE.MatchString(w.text) {
				continue
			}
			flag := cpUnquoted(w.text)
			if strings.HasPrefix(flag, "-") && flag != "-" {
				if isGrep {
					if suiteGrepPatternFlags[flag] {
						patternPending = false
						i++
					} else if suiteGrepShortPatFlagRE.MatchString(flag) {
						patternPending = false
					}
				}
				continue
			}
			if patternPending {
				patternPending = false
				continue
			}
			to, ok := fresh[cpUnquoted(w.text)]
			if !ok {
				continue
			}
			qOff := 0
			if len(w.text) > 0 && (w.text[0] == '\'' || w.text[0] == '"') {
				qOff = 1
			}
			edits = append(edits, suiteTextEdit{
				start: w.start + qOff,
				end:   w.start + len(w.text) - qOff,
				text:  to,
			})
		}
	}
	return edits
}

func suiteRedirectRunnerOutputsToFreshFiles(command string) string {
	statements := suiteRunnerOutputStatements(command)
	if len(statements) == 0 {
		return command
	}
	words := suiteWordSpans(command)
	var edits []suiteTextEdit
	fresh := make(map[string]string)
	for _, st := range statements {
		text := command[st.start:st.end]
		edits = append(edits, suiteFreshRedirectEdits(text, st.start, words, fresh)...)
		if st.tee {
			edits = append(edits, suiteFreshTeeEdits(text, st.start, fresh)...)
		}
	}
	edits = append(edits, suiteFreshReportReadEdits(command, statements, fresh)...)
	return suiteApplyTextEdits(command, edits)
}

var suiteValueFlags = map[string]bool{
	"--add-reporter": true, "--browser": true, "-c": true, "--config": true,
	"--global-timeout": true, "-g": true, "--grep": true, "-G": true,
	"--grep-invert": true, "--last-failed-file": true, "--max-failures": true,
	"--output": true, "--repeat-each": true, "--reporter": true, "--retries": true,
	"--run-agents": true, "--shard": true, "--test-list": true, "--test-list-invert": true,
	"--timeout": true, "--trace": true, "--tsconfig": true, "--ui-host": true,
	"--ui-port": true, "--update-source-method": true, "-j": true, "--workers": true,
}

var suiteOptionalValueFlags = map[string]bool{
	"--debug": true, "--only-changed": true, "-u": true, "--update-snapshots": true,
}

var suiteVariadicValueFlags = map[string]bool{"--project": true}

func suiteRewritePositionalSelections(args string, rewrite func(string) *string) string {
	matches := suiteArgumentWordRE.FindAllStringIndex(args, -1)
	type argWord struct {
		text  string
		start int
	}
	words := make([]argWord, len(matches))
	for i, m := range matches {
		words[i] = argWord{text: args[m[0]:m[1]], start: m[0]}
	}
	edits := make(map[int]*string)
	at := 0
	for at < len(words) {
		word := words[at].text
		if cpRedirectOperatorRE.MatchString(word) {
			at += 2
			continue
		}
		if cpRedirectWordRE.MatchString(word) {
			at++
			continue
		}
		if strings.HasPrefix(word, "-") && word != "-" {
			if strings.Contains(word, "=") {
				at++
				continue
			}
			if suiteOptionalValueFlags[word] {
				if at+1 < len(words) && !strings.HasPrefix(words[at+1].text, "-") {
					at += 2
				} else {
					at++
				}
				continue
			}
			if suiteVariadicValueFlags[word] {
				at++
				for at < len(words) && !strings.HasPrefix(words[at].text, "-") {
					at++
				}
				continue
			}
			if suiteValueFlags[word] {
				at += 2
			} else {
				at++
			}
			continue
		}
		edits[at] = rewrite(word)
		at++
	}
	var out strings.Builder
	cursor := 0
	for i, w := range words {
		replacement, hasEdit := edits[i]
		if !hasEdit {
			continue
		}
		start := w.start
		if replacement == nil {
			for start > cursor && isASCIIWhitespace(args[start-1]) {
				start--
			}
		}
		out.WriteString(args[cursor:start])
		if replacement != nil {
			out.WriteString(*replacement)
		}
		cursor = w.start + len(w.text)
	}
	out.WriteString(args[cursor:])
	return out.String()
}

func suiteDropSupersededSelections(args string, locations []string) string {
	if len(locations) == 0 {
		return args
	}
	return suiteRewritePositionalSelections(args, func(string) *string { return nil })
}

// stripFlagWithNegativeLookahead removes `\s*<flag>` whenever not followed by any byte matching rejectNext.
func stripFlagWithBoundary(s, flag string, rejectNext func(byte) bool) string {
	var out strings.Builder
	i := 0
	for i < len(s) {
		rel := strings.Index(s[i:], flag)
		if rel < 0 {
			out.WriteString(s[i:])
			break
		}
		matchStart := i + rel
		matchEnd := matchStart + len(flag)
		if matchEnd < len(s) && rejectNext(s[matchEnd]) {
			out.WriteString(s[i:matchEnd])
			i = matchEnd
			continue
		}
		wsStart := matchStart
		for wsStart > i && isASCIIWhitespace(s[wsStart-1]) {
			wsStart--
		}
		out.WriteString(s[i:wsStart])
		i = matchEnd
	}
	return out.String()
}

// ScopedRerunOptions configures ScopedRerunCommand.
type ScopedRerunOptions struct {
	SuiteSettings bool
}

// ScopedRerunCommand rewrites a whole-suite Playwright command to rerun only the
// specified failure locations, redirecting output logs to fresh sibling files.
func ScopedRerunCommand(
	command string,
	locations []string,
	excluded []string,
	config string,
	cwd string,
	env []RunEnvSetting,
	options *ScopedRerunOptions,
) string {
	run := suitePlaywrightStatement(command)
	if run == nil {
		return command
	}
	statement := command[run.start:run.end]
	tail := command[run.end:]
	args := command[run.afterRunner:run.end]

	invert := ""
	if len(excluded) > 0 && !suiteGrepInvertFlagRE.MatchString(command) {
		var escaped []string
		for _, t := range excluded {
			norm := strings.TrimSpace(suiteWhitespaceRunRE.ReplaceAllString(t, " "))
			if norm != "" {
				escaped = append(escaped, escapeJSRegexLiteral(norm))
			}
		}
		if len(escaped) > 0 {
			invert = " --grep-invert " + ShellQuote(strings.Join(escaped, "|"))
		}
	}
	carry := ""
	if config != "" && !NamesSuiteConfig(statement) {
		carry = " --config " + ShellQuote(config)
	}
	narrowed := suitePlaywrightLocations(locations, command, cwd)
	keptSettings := options != nil && options.SuiteSettings
	dropped := suiteDropSupersededSelections(args, narrowed)
	if keptSettings {
		dropped = stripFlagWithBoundary(dropped, "--trace=retain-on-failure", func(b byte) bool {
			return isWordCharByte(b) || b == '-'
		})
	}
	dropped = stripFlagWithBoundary(dropped, "--last-failed", func(b byte) bool { return b == '-' })
	dropped = suiteRetriesFlagRE.ReplaceAllString(dropped, "")

	retriesPart := " --retries=0"
	if keptSettings {
		retriesPart = ""
	}
	scoped := command[:run.afterRunner] + " " + strings.Join(narrowed, " ") + retriesPart + carry + invert + dropped
	rerunTail := tail
	if len(SuiteRunStatements(tail)) > 0 {
		rerunTail = ""
	}
	return WithRunEnv(suiteRedirectRunnerOutputsToFreshFiles(scoped+rerunTail), env)
}

func suiteEnvValueOf(command, name string) (string, bool) {
	for _, m := range suiteEnvWordRE.FindAllStringSubmatch(command, -1) {
		if m[2] == name {
			return cpUnquotedWord(m[3]), true
		}
	}
	return "", false
}

func suiteWithoutEnvWord(command, name string) string {
	re := regexp.MustCompile(`(^|[\s;&|(])(?:export[ \t]+|env[ \t]+)?` + regexp.QuoteMeta(name) + `=('[^']*'|"[^"]*"|[^\s;&|]+)`)
	idx := re.FindStringSubmatchIndex(command)
	if idx == nil {
		return command
	}
	start := idx[0] + (idx[3] - idx[2])
	end := idx[1]
	leftStart := start
	for leftStart > 0 && (command[leftStart-1] == ' ' || command[leftStart-1] == '\t') {
		leftStart--
	}
	leftLen := start - leftStart
	chainRE := regexp.MustCompile(`^[ \t]*(?:&&|\|\||;)[ \t]*`)
	if cm := chainRE.FindStringIndex(command[end:]); cm != nil && leftLen > 0 {
		return command[:start] + command[end+cm[1]:]
	}
	if leftLen > 0 {
		return command[:start-leftLen] + command[end:]
	}
	rightEnd := end
	for rightEnd < len(command) && (command[rightEnd] == ' ' || command[rightEnd] == '\t') {
		rightEnd++
	}
	return command[:start] + command[rightEnd:]
}

// WithRunEnv places required NAME=value environment settings directly before the Playwright run statement.
func WithRunEnv(command string, settings []RunEnvSetting) string {
	var added []string
	out := command
	for _, setting := range settings {
		if val, ok := suiteEnvValueOf(out, setting.Name); ok && val == setting.Value {
			continue
		}
		out = suiteWithoutEnvWord(out, setting.Name)
		added = append(added, setting.Name+"="+setting.Value)
	}
	if len(added) == 0 {
		return command
	}
	var at *int
	for _, entry := range LocatedCommandSegments(out) {
		if entry.Segment != nil && suitePlaywrightRunRE.MatchString(entry.Segment.Text) {
			at = entry.AssignmentOffset
			break
		}
	}
	words := strings.Join(added, " ")
	if at == nil {
		return "export " + words + " && " + out
	}
	return out[:*at] + words + " " + out[*at:]
}

// SuiteRunDirectory returns the absolute directory in which the Playwright statement runs, or "".
func SuiteRunDirectory(command, cwd string) string {
	dirs := make(map[string]string)
	hasDir := make(map[string]bool)
	if strings.HasPrefix(cwd, "/") {
		dirs[""] = posixpath.Clean(cwd)
		hasDir[""] = true
	} else {
		dirs[""] = ""
		hasDir[""] = true
	}
	for _, located := range LocatedCommandSegments(command) {
		scope := located.ShellScope
		key := strings.Join(scope, "\x00")
		if !hasDir[key] {
			parent := scope
			for len(parent) > 0 {
				parent = parent[:len(parent)-1]
				pk := strings.Join(parent, "\x00")
				if hasDir[pk] {
					dirs[key] = dirs[pk]
					hasDir[key] = true
					break
				}
			}
		}
		seg := located.Segment
		if seg == nil {
			continue
		}
		if seg.Program == "cd" {
			words := make([]string, len(seg.Args))
			for i, a := range seg.Args {
				words[i] = cpUnquoted(a)
			}
			for len(words) > 0 && (words[0] == "--" || words[0] == "-L" || words[0] == "-P") {
				words = words[1:]
			}
			target := ""
			if len(words) > 0 {
				target = words[0]
			}
			cur := dirs[key]
			if target == "" || strings.HasPrefix(target, "-") || strings.HasPrefix(target, "~") || !suiteLiteralDirRE.MatchString(target) {
				dirs[key] = ""
			} else if strings.HasPrefix(target, "/") {
				dirs[key] = posixpath.Clean(target)
			} else if cur == "" {
				dirs[key] = ""
			} else {
				dirs[key] = posixpath.Clean(posixpath.Join(cur, target))
			}
		}
		if seg.Program == "playwright" && len(seg.Args) > 0 && seg.Args[0] == "test" {
			return dirs[key]
		}
	}
	return ""
}

func suitePlaywrightLocations(locations []string, command, cwd string) []string {
	base := SuiteRunDirectory(command, cwd)
	out := make([]string, len(locations))
	for i, loc := range locations {
		file, suffix := "", ""
		if m := suiteLocationLineRE.FindStringSubmatch(loc); m != nil {
			file, suffix = m[1], m[2]
		}
		if !strings.HasPrefix(file, "./") && !strings.HasPrefix(file, "../") {
			out[i] = loc
			continue
		}
		var resolved string
		if base == "" {
			resolved = suiteLeadingDotsRE.ReplaceAllString(file, "")
		} else {
			resolved = posixpath.Clean(posixpath.Join(base, file))
		}
		out[i] = resolved + suffix
	}
	return out
}

// ResolvePlaywrightSelectionPaths resolves literal `./`/`../` Playwright positional file
// selections against the runner's directory, escaping regex metacharacters and shell-quoting.
func ResolvePlaywrightSelectionPaths(command, cwd string) string {
	run := suitePlaywrightStatement(command)
	if run == nil {
		return command
	}
	base := SuiteRunDirectory(command, cwd)
	if base == "" {
		return command
	}
	args := command[run.afterRunner:run.end]
	resolved := suiteRewritePositionalSelections(args, func(word string) *string {
		raw := cpUnquoted(word)
		file, suffix := raw, ""
		if m := suiteLocationLineRE.FindStringSubmatch(raw); m != nil {
			file, suffix = m[1], m[2]
		}
		if !suiteDotRelSelectionRE.MatchString(file) {
			w := word
			return &w
		}
		abs := posixpath.Clean(posixpath.Join(base, file))
		q := ShellQuote(escapeJSRegexLiteral(abs) + suffix)
		return &q
	})
	return command[:run.afterRunner] + resolved + command[run.end:]
}

// SuiteRunInFlight describes an active background run for overlap detection.
type SuiteRunInFlight struct {
	RunsSuite        bool   `json:"runsSuite"`
	Target           string `json:"target"`
	StoppedByCommand bool   `json:"stoppedByCommand,omitempty"`
}

// SuiteRunInTheWay returns the first active suite run targeting the same app/database
// that is not stopped by the candidate command, or nil when nothing conflicts.
func SuiteRunInTheWay[T interface{ SuiteRunInfo() SuiteRunInFlight }](candidateTarget string, inFlight []T) *T {
	for i := range inFlight {
		info := inFlight[i].SuiteRunInfo()
		if info.RunsSuite && info.Target == candidateTarget && !info.StoppedByCommand {
			return &inFlight[i]
		}
	}
	return nil
}

// SuiteRunInfo implements the SuiteRunInTheWay constraint on SuiteRunInFlight itself.
func (s SuiteRunInFlight) SuiteRunInfo() SuiteRunInFlight { return s }

// FirstSuiteRunInTheWay is a direct non-generic helper over []SuiteRunInFlight.
func FirstSuiteRunInTheWay(candidateTarget string, inFlight []SuiteRunInFlight) *SuiteRunInFlight {
	return SuiteRunInTheWay(candidateTarget, inFlight)
}

// DiagnosisRunContext provides caller context for IsDiagnosisRun.
type DiagnosisRunContext struct {
	ApprovedExclusions []string
	PlatformProof      bool
}

type platformProofContextKey struct{}

// WithPlatformProof marks a context as launching the platform's own graded proof
// (the Go equivalent of TS's unforgeable PLATFORM_PROOF symbol).
func WithPlatformProof(ctx context.Context) context.Context {
	return context.WithValue(ctx, platformProofContextKey{}, true)
}

// IsPlatformProofLaunch reports whether ctx carries the unforgeable platform-proof mark.
func IsPlatformProofLaunch(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(platformProofContextKey{}).(bool)
	return v
}

func suitePlaywrightRunText(command string) string {
	for _, seg := range CommandSegments(WithoutHeredocs(command)) {
		if suitePlaywrightRunRE.MatchString(seg.Text) {
			return seg.Text
		}
	}
	return ""
}

func suiteBoundsFailures(command string) bool {
	hasFlag := false
	for _, idx := range suiteMaxFailuresHeadRE.FindAllStringIndex(command, -1) {
		end := idx[1]
		if end < len(command) && (isWordCharByte(command[end]) || command[end] == '-') {
			continue
		}
		hasFlag = true
		break
	}
	if !hasFlag {
		return false
	}
	m := suiteMaxFailuresValRE.FindStringSubmatch(command)
	if m == nil {
		return true
	}
	val, err := strconv.Atoi(strings.ReplaceAll(m[2], "_", ""))
	if err != nil {
		return true
	}
	return val != 0
}

func suiteGrepInvertPattern(run string) (string, bool) {
	matches := suiteGrepInvertValRE.FindAllStringSubmatch(run, -1)
	if len(matches) == 0 {
		return "", false
	}
	last := matches[len(matches)-1]
	if last[1] != "" || strings.Contains(last[0], "''") {
		return last[1], true
	}
	if last[2] != "" || strings.Contains(last[0], `""`) {
		return last[2], true
	}
	if last[3] != "" {
		return last[3], true
	}
	return "", false
}

func suiteWithoutGrepInvert(run string) string {
	return suiteGrepInvertValRE.ReplaceAllString(run, " ")
}

func suiteNamesOnlySelection(run string) bool {
	return suiteNamedSelectionRE.MatchString(run) && !suiteFilteredSelectRE.MatchString(run)
}

// IsDiagnosisRun reports whether command walks a narrowed/capped subset of a Playwright suite
// (or a non-proof run) rather than a whole-suite or platform-proof run.
func IsDiagnosisRun(command string, ctx *DiagnosisRunContext) bool {
	if suiteBoundsFailures(command) {
		return true
	}
	run := suitePlaywrightRunText(command)
	if run == "" {
		return false
	}
	if CommandRunsNoTests(run) {
		return true
	}
	inverted, hasInverted := suiteGrepInvertPattern(run)
	selection := run
	if hasInverted {
		selection = suiteWithoutGrepInvert(run)
	}
	if suiteNamedSelectionRE.MatchString(selection) || suiteFilteredSelectRE.MatchString(selection) {
		if ctx != nil && ctx.PlatformProof && suiteNamesOnlySelection(selection) && SuiteCommandTarget(command) != "local" {
			return false
		}
		return true
	}
	if !hasInverted {
		return false
	}
	var approved []string
	if ctx != nil {
		approved = ctx.ApprovedExclusions
	}
	return len(MatchingExcludedTitles(inverted, approved)) == 0
}
