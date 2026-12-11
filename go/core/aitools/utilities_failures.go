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

// ── Running log inspection & failure grouping ────────────────────────────────

const (
	RunningFailureLines     = 40
	RunningTailBytes        = 1000
	RunningFailureLineRE    = `^[[:space:]]*(✘|✗|×|✖|✕|[0-9]+\)|[0-9]+ (passed|failed|flaky|skipped|did not run)|FAIL|FAILED|ERROR|Error:|error:|Traceback|AssertionError)`
	RepeatingCauseTailBytes = 40_000
	CommandPlanLogChars     = 4_000_000
	RunningLogReadBytes     = RepeatingCauseTailBytes
	RepeatingFailureMin     = 3
	RepeatingFailureListed  = 5
	ToolResultChars         = 8000
	FailureCausesChars      = ToolResultChars - 2600
	FailureCausesListed     = 12
	failureCausesOmitChars  = 800
	FailureCauseTestsListed = 6
	UniversalCauseFiles     = 3
	EmptyPageCauseTests     = 3
	ConnectionCauseTests    = 3
	failureEvidenceChars    = 200
)

// RunningLogRead holds a bounded contiguous tail of a running task log and its total size.
type RunningLogRead struct {
	Text  string `json:"text"`
	Bytes *int   `json:"bytes"`
}

// RunningOutputSliceCommand builds the shell command returning the first failure lines + tail of a running log.
func RunningOutputSliceCommand(log string, own ...string) string {
	ownPart := ""
	if len(own) > 0 && own[0] != "" {
		ownPart = " " + ShellQuote(own[0])
	}
	read := fmt.Sprintf("cat %s%s 2>/dev/null", log, ownPart)
	return fmt.Sprintf(
		"{ %s | grep -aE %s | head -%d | cut -c1-300; echo; %s | tail -c %d; }",
		read, ShellQuote(RunningFailureLineRE), RunningFailureLines, read, RunningTailBytes,
	)
}

// RunningCauseCommand builds the shell command reading enough of a running log to diagnose repeating causes.
func RunningCauseCommand(log string, own string, command string) string {
	ownPart := ""
	if own != "" {
		ownPart = " " + ShellQuote(own)
	}
	read := fmt.Sprintf("cat %s%s 2>/dev/null", log, ownPart)
	if command != "" {
		if plan, ok := ParseCommandPlan(command); ok {
			return fmt.Sprintf("%s | awk %s", read, ShellQuote(CommandPlanLogRead(plan, CommandPlanLogChars)))
		}
	}
	return fmt.Sprintf("%s | tail -c %d", read, RepeatingCauseTailBytes)
}

// RunningLogReadCommand builds the shell command returning the log byte count followed by its bounded tail.
func RunningLogReadCommand(log string, own ...string) string {
	ownPart := ""
	if len(own) > 0 && own[0] != "" {
		ownPart = " " + ShellQuote(own[0])
	}
	read := fmt.Sprintf("cat %s%s 2>/dev/null", log, ownPart)
	return fmt.Sprintf("{ %s | wc -c; %s | tail -c %d; }", read, read, RunningLogReadBytes)
}

var runningLogSizeLineRE = regexp.MustCompile(`^[\t ]*(\d+)[\t ]*\r?\n`)

// ParseRunningLogRead parses stdout from RunningLogReadCommand, returning nil if size header is missing.
func ParseRunningLogRead(stdout string) *RunningLogRead {
	loc := runningLogSizeLineRE.FindStringSubmatchIndex(stdout)
	if loc == nil {
		return nil
	}
	n, err := strconv.Atoi(stdout[loc[2]:loc[3]])
	if err != nil {
		return nil
	}
	return &RunningLogRead{
		Text:  stdout[loc[1]:],
		Bytes: &n,
	}
}

// FailedTest represents one failed test parsed from a runner log.
type FailedTest struct {
	Where   string   `json:"where"`
	Title   string   `json:"title"`
	Seconds *float64 `json:"seconds"`
}

// RepeatingFailure represents a cause repeating across distinct failing tests.
type RepeatingFailure struct {
	Count   int          `json:"count"`
	Message *string      `json:"message"`
	Seconds *float64     `json:"seconds"`
	Tests   []FailedTest `json:"tests"`
}

// UniversalCause represents a repeating cause failing an entire suite run.
type UniversalCause struct {
	Count              int          `json:"count"`
	Files              []string     `json:"files"`
	PageRendersNothing bool         `json:"pageRendersNothing,omitempty"`
	PageError          string       `json:"pageError,omitempty"`
	Tests              []FailedTest `json:"tests,omitempty"`
}

// PrecedingClick records an adjacent awaited click directly before a timed-out wait.
type PrecedingClick struct {
	Call  string `json:"call"`
	Where string `json:"where,omitempty"`
}

// FailureCause groups distinct failing tests sharing one cause signature or duration band.
type FailureCause struct {
	Message        *string         `json:"message"`
	Seconds        *float64        `json:"seconds"`
	Tests          []FailedTest    `json:"tests"`
	Evidence       []string        `json:"evidence"`
	BudgetMS       *int            `json:"budgetMs,omitempty"`
	Kind           RunFailureKind  `json:"kind"`
	PageShowed     []string        `json:"pageShowed,omitempty"`
	PrecedingClick *PrecedingClick `json:"precedingClick,omitempty"`
}

// CausePageErrors carries page error alerts and landmark facts read from error-context.md.
type CausePageErrors struct {
	Where     string   `json:"where"`
	Items     []string `json:"items"`
	Landmarks []string `json:"landmarks,omitempty"`
	Populated *bool    `json:"populated,omitempty"`
}

// RequiredLandmark names a landmark role required by a failing selector ("navigation" or "banner").
type RequiredLandmark string

const (
	LandmarkNavigation RequiredLandmark = "navigation"
	LandmarkBanner     RequiredLandmark = "banner"
)

// FailureRunContext supplies run metadata to FailureCausesNote and RerunOfRunningSuite.
type FailureRunContext struct {
	Command string
	Cwd     string
	Log     string
	Config  string
	Env     []RunEnvSetting
}

// RepeatingFailureNoteOptions supplies run facts to RepeatingFailureNote.
type RepeatingFailureNoteOptions struct {
	TaskID             string
	Log                string
	Stop               string
	Universal          *UniversalCause
	Run                *FailureRunContext
	EditsInvalidateRun bool
}

// InlineFailureBodyOptions configures LogShowsInlineFailureBodies.
type InlineFailureBodyOptions struct {
	FinalOnly         bool
	NoRetries         bool
	ExcludeTestBudget bool
	OnCause           func(cause string)
}

var (
	failAnsiSGRRE         = regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]`)
	failListResultLineRE  = regexp.MustCompile(`^\s*([✓✘])\s+\d+\s+(?:\[[^\]\n]*\]\s*›\s*)?(.+?)\s+\((\d+(?:\.\d+)?)\s*(ms|s|m)\)\s*$`)
	failTitleLocationRE   = regexp.MustCompile(`^(.*?:\d+)(?::\d+)?$`)
	failTestBudgetErrRE   = regexp.MustCompile(`^(?:Error: )?Test timeout of (\d+)ms exceeded\b`)
	failThrownErrLineRE   = regexp.MustCompile(`^(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b`)
	failTargetClosedRE    = regexp.MustCompile(`^Error: (?:page|locator)\.[^:]+: Target page, context or browser has been closed`)
	failRetrySplitRE      = regexp.MustCompile(`(?m)^\s*Retry #\d+[^\n]*$`)
	failSkippedRowRE      = regexp.MustCompile(`^\s*-\s+\d+\s+`)
	failCodeFrameLineRE   = regexp.MustCompile(`^(?:at\s|\d+ \||>\s*\d+ \||\|)`)
	failBodyErrOrBudgetRE = regexp.MustCompile(`^(?:(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b|Test timeout of \d+ms exceeded)`)
	failWaitedDetailRE    = regexp.MustCompile(`^-?\s*waiting for (?:locator\(|navigation|element|selector)`)
	failResolvedElemsRE   = regexp.MustCompile(`(?i)resolved to \d+ elements?`)
	failNumberedElemRE    = regexp.MustCompile(`^\d+\)\s`)
	failTimeoutExpectRE   = regexp.MustCompile(`^(?:TimeoutError:|(?:Error: )?Test timeout of |Error: expect\().*(?:exceeded|failed)`)
	failSourceFrameRowRE  = regexp.MustCompile(`^\s*(>)?\s*(\d+)\s*\|\s?(.*)$`)
	failStateOptRE        = regexp.MustCompile(`(?:\bstate|['"]state['"])\s*:\s*([^,}]+)`)
	failStateVisAttRE     = regexp.MustCompile(`^['"](?:visible|attached)['"]$`)
	failAtLocationRE      = regexp.MustCompile(`(?m)^\s*at\s+(\S+?):(\d+)(?::\d+)?\s*$`)
	failNormDurationRE    = regexp.MustCompile(`\b\d+(?:\.\d+)?\s*(?:ms|s|m)\b`)
	failNormHostPortRE    = regexp.MustCompile(`\b(\d{1,3}(?:\.\d{1,3}){3}|localhost|0\.0\.0\.0):\d+`)
	failNormBigNumRE      = regexp.MustCompile(`\b\d{5,}\b`)
	failNormUUIDRE        = regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`)
	failRetryRowSuffixRE  = regexp.MustCompile(`\s*\(retry #\d+\)$`)
	failRetryBodySepRE    = regexp.MustCompile(`(?m)^\s*Retry #\d+\b`)
	failSpecLineSuffixRE  = regexp.MustCompile(`:\d+$`)
	failLocatorWaitRE     = regexp.MustCompile(`waiting for locator\(|element\(s\) not found|toBeVisible\(\) failed`)
	failElementFoundRE    = regexp.MustCompile(`locator resolved to (?:<|[1-9]\d* elements?\b)|element is (?:not (?:visible|enabled|stable|attached)\b|outside of the viewport)`)
	failPageErrorLineRE   = regexp.MustCompile(`(?m)^\s*(?:\[pageerror\]|pageerror:)\s*(.+)$`)
	failUncaughtPageErrRE = regexp.MustCompile(`(?m)^\s*Uncaught(?:\s+Error)?:\s*(.+)$`)
	failConnectionCauseRE = regexp.MustCompile(`(?i)\bpage\.goto\b[^\n]*\btimeout\b|\bnet::ERR_[A-Z0-9_]+\b|\bECONNREFUSED\b`)
	failSpecFileArgRE     = regexp.MustCompile(`\.(?:spec|test)\.[cm]?[jt]sx?(?::\d+(?::\d+)?)?$`)
	failLineColStripRE    = regexp.MustCompile(`:\d+(?::\d+)?$`)
	failSpecFileLineRefRE = regexp.MustCompile(`^(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?$`)
	failSpecWhereLineRE   = regexp.MustCompile(`^(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)$`)
	failFlakyTallyRE      = regexp.MustCompile(`^\s*[1-9]\d*\s+flaky\b`)
	failFlakyHeadingRE    = regexp.MustCompile(`^\s+\[[^\]\n]+\]\s*›\s*(.+)$`)
	failInvalidNavURLRE   = regexp.MustCompile(`(?i)Cannot navigate to invalid URL`)
	failNetworkErrTextRE  = regexp.MustCompile(`\bnet::ERR_[A-Z0-9_]+\b`)
	failClippedHeaderRE   = regexp.MustCompile(`^…\((\d+) earlier (characters|bytes) omitted\)`)
	failFormValidationRE  = regexp.MustCompile(`(?i)\b(?:blank|required|invalid|must be)\b`)
	failPlaywrightPkgRE   = regexp.MustCompile(`^(?:playwright|@playwright/test)(?:@.+)?$`)
	failTimeoutWordRE     = regexp.MustCompile(`(?i)timeout|timed out`)
	failPageGotoRE        = regexp.MustCompile(`\bpage\.goto\b|navigating to`)

	failClickWaitCallREs = func() (wait1, wait2, click *regexp.Regexp) {
		args := `(?:[^()'"` + "`" + `;\n]|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|` + "`[^`$]*`" + `)*`
		lit := `(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|` + "`[^`$]*`" + `)`
		opts := `\{[^{};]*\}`
		loc := `(?:locator|getByRole|getByText|getByTestId)\(` + args + `\)(?:\.(?:first|last)\(\)|\.nth\(\d+\))?`
		page := `([$A-Z_a-z][$\w]*)`
		wait1 = regexp.MustCompile(`^await\s+` + page + `\.(?:waitForSelector\(\s*` + lit + `\s*(?:,\s*` + opts + `\s*)?\)|` + loc + `\.waitFor\(\s*(?:` + opts + `\s*)?\));?$`)
		wait2 = regexp.MustCompile(`^await\s+expect\(` + page + `\.` + loc + `\)\.toBeVisible\(\s*(?:` + opts + `\s*)?\);?$`)
		click = regexp.MustCompile(`^await\s+` + page + `\.(?:(?:click|dblclick|tap)\(` + args + `\)|` + loc + `\.(?:click|dblclick|tap)\(` + args + `\));?$`)
		return
	}
)

var (
	failWaitRE1, failWaitRE2, failClickRE = failClickWaitCallREs()
	failQuotedLocatorSQ                   = regexp.MustCompile(`locator\(\s*'([^']*)'`)
	failQuotedLocatorDQ                   = regexp.MustCompile(`locator\(\s*"([^"]*)"`)
	failQuotedRoleSQ                      = regexp.MustCompile(`(?i)getByRole\(\s*'(navigation|banner)'`)
	failQuotedRoleDQ                      = regexp.MustCompile(`(?i)getByRole\(\s*"(navigation|banner)"`)
	failHrefFilterSQ                      = regexp.MustCompile(`\[(?:href|to)\s*=\s*'([^']+)'\]`)
	failHrefFilterDQ                      = regexp.MustCompile(`\[(?:href|to)\s*=\s*"([^"]+)"\]`)
	failNavRoleAttrRE                     = regexp.MustCompile(`(?i)\[role\s*=\s*['"]?navigation['"]?\]`)
	failBannerRoleAttrRE                  = regexp.MustCompile(`(?i)\[role\s*=\s*['"]?banner['"]?\]`)
	failNavbarClassRE                     = regexp.MustCompile(`(?i)\.navbar(?:-[a-z-]+)?`)
	failNavTagRE                          = regexp.MustCompile(`(?i)(?:^|[\s>+~,(])nav`)
	failHeaderTagRE                       = regexp.MustCompile(`(?i)(?:^|[\s>+~,(])header`)
)

var failPlaywrightValueFlags = map[string]bool{
	"-c": true, "-g": true, "-j": true, "-x": true,
	"--config": true, "--global-timeout": true, "--grep": true, "--grep-invert": true,
	"--max-failures": true, "--output": true, "--project": true, "--repeat-each": true,
	"--reporter": true, "--retries": true, "--shard": true, "--timeout": true,
	"--trace": true, "--ui-host": true, "--ui-port": true, "--workers": true,
}

func splitTitlePath(titlePath string) (where, title string) {
	parts := strings.Split(titlePath, " › ")
	if len(parts) > 0 {
		if m := failTitleLocationRE.FindStringSubmatch(strings.TrimSpace(parts[0])); m != nil {
			t := ""
			if len(parts) > 1 {
				t = strings.TrimSpace(parts[len(parts)-1])
			}
			return m[1], t
		}
	}
	return "", strings.TrimSpace(strings.Join(parts, " › "))
}

func parsePWDurationSeconds(value, unit string) float64 {
	n, _ := strconv.ParseFloat(value, 64)
	switch unit {
	case "ms":
		return n / 1000.0
	case "m":
		return n * 60.0
	default:
		return n
	}
}

func failedTestsFromLog(log string) []FailedTest {
	var out []FailedTest
	for _, line := range strings.Split(log, "\n") {
		m := failListResultLineRE.FindStringSubmatch(line)
		if m == nil || m[1] != "✘" {
			continue
		}
		where, title := splitTitlePath(m[2])
		secs := parsePWDurationSeconds(m[3], m[4])
		out = append(out, FailedTest{Where: where, Title: title, Seconds: &secs})
	}
	return out
}

func failureBodyLines(block string) []string {
	attempts := failRetrySplitRE.Split(block, -1)
	bodies := make([][]string, len(attempts))
	for idx, attempt := range attempts {
		rawLines := strings.Split(attempt, "\n")
		if idx == 0 && len(rawLines) > 0 {
			rawLines = rawLines[1:]
		}
		var cleaned []string
		for _, raw := range rawLines {
			l := strings.TrimSpace(failAnsiSGRRE.ReplaceAllString(raw, ""))
			if l == "" || failListResultLineRE.MatchString(l) || failSkippedRowRE.MatchString(l) ||
				failCodeFrameLineRE.MatchString(l) || strings.HasPrefix(l, "Error Context:") {
				continue
			}
			cleaned = append(cleaned, l)
		}
		bodies[idx] = cleaned
	}
	for _, b := range bodies {
		for _, l := range b {
			if failBodyErrOrBudgetRE.MatchString(l) {
				return b
			}
		}
	}
	for _, b := range bodies {
		if len(b) > 0 {
			return b
		}
	}
	return nil
}

func failureErrorLine(body []string) string {
	timeout := ""
	for _, l := range body {
		if failTestBudgetErrRE.MatchString(l) {
			timeout = l
			break
		}
	}
	for _, l := range body {
		if !failThrownErrLineRE.MatchString(l) {
			continue
		}
		if timeout != "" && (l == timeout || failTargetClosedRE.MatchString(l)) {
			continue
		}
		return l
	}
	if timeout != "" {
		return timeout
	}
	for _, l := range body {
		if !utilRetryStartRE.MatchString(l) {
			return l
		}
	}
	return ""
}

func failureDetailLine(body []string) string {
	for _, l := range body {
		if failWaitedDetailRE.MatchString(l) {
			return strings.TrimPrefix(strings.TrimPrefix(l, "- "), "-")
		}
	}
	locator := ""
	for _, l := range body {
		if strings.HasPrefix(l, "Locator: ") {
			locator = l
			break
		}
	}
	if locator == "" {
		return ""
	}
	parts := []string{locator}
	for _, l := range body {
		if strings.HasPrefix(l, "Expected") && (len(l) == 8 || !isWordCharByte(l[8])) {
			parts = append(parts, l)
			break
		}
	}
	for _, l := range body {
		if strings.HasPrefix(l, "Received") && (len(l) == 8 || !isWordCharByte(l[8])) {
			parts = append(parts, l)
			break
		}
	}
	return strings.Join(parts, " · ")
}

func failureEvidenceLines(body []string, message string) []string {
	carried := func(line string) bool { return message != "" && strings.Contains(message, line) }
	if message != "" && failResolvedElemsRE.MatchString(message) {
		var elems []string
		for _, l := range body {
			if failNumberedElemRE.MatchString(l) {
				elems = append(elems, l)
				if len(elems) == 2 {
					break
				}
			}
		}
		if len(elems) > 0 {
			return elems
		}
	}
	expected, received := "", ""
	for _, l := range body {
		if expected == "" && strings.HasPrefix(l, "Expected") && (len(l) == 8 || !isWordCharByte(l[8])) {
			expected = l
		}
		if received == "" && strings.HasPrefix(l, "Received") && (len(l) == 8 || !isWordCharByte(l[8])) {
			received = l
		}
	}
	if expected != "" && received != "" {
		return []string{expected, received}
	}
	var picked []string
	for _, l := range body {
		if failWaitedDetailRE.MatchString(l) {
			picked = append(picked, strings.TrimSpace(strings.TrimPrefix(l, "-")))
			break
		}
	}
	for _, l := range body {
		if strings.HasPrefix(l, "Locator: ") {
			picked = append(picked, l)
			break
		}
	}
	if len(body) > 1 {
		for _, l := range body[1:] {
			if strings.HasPrefix(l, "Error: ") {
				picked = append(picked, l)
				break
			}
		}
	}
	var out []string
	for _, l := range picked {
		if !carried(l) {
			out = append(out, l)
			if len(out) == 2 {
				break
			}
		}
	}
	return out
}

func completedClickBeforeWait(block string) *PrecedingClick {
	errLine := failureErrorLine(failureBodyLines(block))
	if !failTimeoutExpectRE.MatchString(errLine) {
		return nil
	}
	type frameRow struct {
		failed bool
		line   int
		code   string
	}
	var frame []frameRow
	for _, l := range strings.Split(block, "\n") {
		if m := failSourceFrameRowRE.FindStringSubmatch(l); m != nil {
			n, _ := strconv.Atoi(m[2])
			frame = append(frame, frameRow{failed: m[1] != "", line: n, code: strings.TrimSpace(m[3])})
		}
	}
	failedIdx := -1
	for i, r := range frame {
		if r.failed {
			failedIdx = i
			break
		}
	}
	if failedIdx < 1 {
		return nil
	}
	waiting := frame[failedIdx].code
	waitMatch := failWaitRE1.FindStringSubmatch(waiting)
	if waitMatch == nil {
		waitMatch = failWaitRE2.FindStringSubmatch(waiting)
	}
	if waitMatch == nil || strings.Contains(waiting, "...") {
		return nil
	}
	for _, st := range failStateOptRE.FindAllStringSubmatch(waiting, -1) {
		if !failStateVisAttRE.MatchString(strings.TrimSpace(st[1])) {
			return nil
		}
	}
	prev := failedIdx - 1
	for prev >= 0 {
		if frame[prev].line != frame[prev+1].line-1 {
			return nil
		}
		action := frame[prev].code
		if action == "" || strings.HasPrefix(action, "//") {
			prev--
			continue
		}
		clickMatch := failClickRE.FindStringSubmatch(action)
		if clickMatch == nil || clickMatch[1] != waitMatch[1] {
			return nil
		}
		where := ""
		if loc := failAtLocationRE.FindStringSubmatch(block); loc != nil {
			if ln, err := strconv.Atoi(loc[2]); err == nil && ln == frame[failedIdx].line {
				where = fmt.Sprintf("%s:%d", loc[1], frame[prev].line)
			}
		}
		return &PrecedingClick{
			Call:  strings.TrimSuffix(action, ";"),
			Where: where,
		}
	}
	return nil
}

func normalizedSignature(s string) string {
	s = failNormDurationRE.ReplaceAllString(s, "<n>")
	s = failNormHostPortRE.ReplaceAllString(s, "$1:<n>")
	s = failNormBigNumRE.ReplaceAllString(s, "<n>")
	s = failNormUUIDRE.ReplaceAllString(s, "<id>")
	return s
}

func failureBudgetMS(block string) *int {
	if !strings.Contains(block, "Test timeout of ") {
		return nil
	}
	m := failTestBudgetErrRE.FindStringSubmatch(failureErrorLine(failureBodyLines(block)))
	if m == nil {
		return nil
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return nil
	}
	return &n
}

func signatureWithBudget(message string, budgetMS int) string {
	return strings.Replace(message, "Test timeout of <n> exceeded", fmt.Sprintf("Test timeout of %dms exceeded", budgetMS), 1)
}

func failureMessage(block string) string {
	body := failureBodyLines(block)
	line := failureErrorLine(body)
	if line == "" {
		return ""
	}
	detail := failureDetailLine(body)
	sig := line
	if detail != "" && !strings.Contains(line, detail) {
		sig = line + " — " + detail
	}
	return normalizedSignature(sig)
}

func testKey(t FailedTest) string {
	return t.Where + "|" + t.Title
}

func retrylessTestKey(t FailedTest) string {
	return t.Where + "|" + failRetryRowSuffixRE.ReplaceAllString(t.Title, "")
}

func distinctFailedTests(tests []FailedTest) []FailedTest {
	seen := make(map[string]bool, len(tests))
	var out []FailedTest
	for _, t := range tests {
		k := testKey(t)
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, t)
	}
	return out
}

// FindRepeatingFailure detects a cause repeating across at least RepeatingFailureMin distinct failing tests.
func FindRepeatingFailure(log string) *RepeatingFailure {
	text := failAnsiSGRRE.ReplaceAllString(log, "")
	byMsg := make(map[string][]FailedTest)
	var msgOrder []string
	withBody := make(map[string]bool)

	for _, block := range FailureBlocks(text) {
		firstLine := block
		if nl := strings.IndexByte(block, '\n'); nl >= 0 {
			firstLine = block[:nl]
		}
		hdr, _ := matchFailureBlockHeader(firstLine)
		where, title := splitTitlePath(hdr)
		msg := failureMessage(block)
		if msg == "" {
			continue
		}
		ft := FailedTest{Where: where, Title: title}
		withBody[testKey(ft)] = true
		if failureBudgetMS(block) != nil {
			continue
		}
		if _, exists := byMsg[msg]; !exists {
			msgOrder = append(msgOrder, msg)
		}
		byMsg[msg] = append(byMsg[msg], ft)
	}

	bestMsg := ""
	var bestMembers []FailedTest
	for _, msg := range msgOrder {
		members := distinctFailedTests(byMsg[msg])
		if len(members) > len(bestMembers) {
			bestMsg = msg
			bestMembers = members
		}
	}
	if len(bestMembers) >= RepeatingFailureMin {
		m := bestMsg
		return &RepeatingFailure{
			Count:   len(bestMembers),
			Message: &m,
			Seconds: nil,
			Tests:   bestMembers,
		}
	}

	var withSeconds []FailedTest
	for _, t := range distinctFailedTests(failedTestsFromLog(text)) {
		if !withBody[testKey(t)] && t.Seconds != nil {
			withSeconds = append(withSeconds, t)
		}
	}
	var best []FailedTest
	for _, t := range withSeconds {
		band := math.Max(0.5, *t.Seconds*0.05)
		var near []FailedTest
		for _, x := range withSeconds {
			if math.Abs(*x.Seconds-*t.Seconds) <= band {
				near = append(near, x)
			}
		}
		if len(near) > len(best) {
			best = near
		}
	}
	if len(best) < RepeatingFailureMin {
		return nil
	}
	sum := 0.0
	for _, t := range best {
		sum += *t.Seconds
	}
	mean := math.Round((sum/float64(len(best)))*10.0) / 10.0
	return &RepeatingFailure{
		Count:   len(best),
		Message: nil,
		Seconds: &mean,
		Tests:   best,
	}
}

type resultRow struct {
	FailedTest
	mark  string
	retry bool
}

func parseResultRows(log string) []resultRow {
	var rows []resultRow
	for _, line := range strings.Split(log, "\n") {
		m := failListResultLineRE.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		where, title := splitTitlePath(m[2])
		secs := parsePWDurationSeconds(m[3], m[4])
		rows = append(rows, resultRow{
			FailedTest: FailedTest{Where: where, Title: title, Seconds: &secs},
			mark:       m[1],
			retry:      failRetryRowSuffixRE.MatchString(title),
		})
	}
	return rows
}

func failureBlockKey(block string) string {
	firstLine := block
	if nl := strings.IndexByte(block, '\n'); nl >= 0 {
		firstLine = block[:nl]
	}
	hdr, ok := matchFailureBlockHeader(firstLine)
	if !ok {
		return ""
	}
	where, title := splitTitlePath(hdr)
	return retrylessTestKey(FailedTest{Where: where, Title: title})
}

func failureIsFinal(rows []resultRow, blocks []string, key string, noRetries bool) bool {
	if noRetries {
		return true
	}
	for _, block := range blocks {
		if failureBlockKey(block) == key && failRetryBodySepRE.MatchString(block) {
			return true
		}
	}
	lastIdx := -1
	for i, row := range rows {
		if retrylessTestKey(row.FailedTest) == key {
			lastIdx = i
		}
	}
	if lastIdx < 0 {
		return false
	}
	last := rows[lastIdx]
	if last.retry {
		return last.mark == "✘"
	}
	for _, row := range rows[lastIdx+1:] {
		if retrylessTestKey(row.FailedTest) != key {
			return true
		}
	}
	return false
}

// LogShowsInlineFailureBodies reports whether log carries inline failure bodies under `✘` rows.
func LogShowsInlineFailureBodies(log string, excluded []string, opts *InlineFailureBodyOptions) bool {
	finalOnly := opts != nil && opts.FinalOnly
	noRetries := opts != nil && opts.NoRetries
	excludeBudget := opts != nil && opts.ExcludeTestBudget

	text := failAnsiSGRRE.ReplaceAllString(log, "")
	failedSet := make(map[string]bool)
	for _, t := range distinctFailedTests(failedTestsFromLog(text)) {
		failedSet[retrylessTestKey(t)] = true
	}
	if len(failedSet) == 0 {
		return false
	}
	blocks := FailureBlocks(text)
	var rows []resultRow
	if finalOnly {
		rows = parseResultRows(text)
	}
	var matched []string
	for _, block := range blocks {
		firstLine := block
		if nl := strings.IndexByte(block, '\n'); nl >= 0 {
			firstLine = block[:nl]
		}
		hdr, ok := matchFailureBlockHeader(firstLine)
		if !ok {
			continue
		}
		where, title := splitTitlePath(hdr)
		heading := title
		if where != "" {
			heading = where + " › " + title
		}
		if len(MatchingExcludedTitles(heading, excluded)) > 0 {
			continue
		}
		key := retrylessTestKey(FailedTest{Where: where, Title: title})
		if !failedSet[key] {
			continue
		}
		if finalOnly && !failureIsFinal(rows, blocks, key, noRetries) {
			continue
		}
		if excludeBudget && failureBudgetMS(block) != nil {
			continue
		}
		matched = append(matched, block)
	}
	if opts != nil && opts.OnCause != nil {
		seen := make(map[string]bool)
		for _, block := range matched {
			if msg := failureMessage(block); msg != "" && !seen[msg] {
				seen[msg] = true
				opts.OnCause(msg)
			}
		}
	}
	return len(matched) > 0
}

func shortSpecFile(file string) string {
	parts := strings.Split(file, "/")
	if len(parts) <= 2 {
		return file
	}
	return strings.Join(parts[len(parts)-2:], "/")
}

func specFileOf(where string) string {
	return failSpecLineSuffixRE.ReplaceAllString(where, "")
}

func resultMarks(text string) []string {
	var out []string
	for _, line := range strings.Split(text, "\n") {
		if m := failListResultLineRE.FindStringSubmatch(line); m != nil {
			out = append(out, m[1])
		}
	}
	return out
}

func failureBlockTests(text string) []FailedTest {
	blocks := FailureBlocks(text)
	out := make([]FailedTest, len(blocks))
	for i, block := range blocks {
		firstLine := block
		if nl := strings.IndexByte(block, '\n'); nl >= 0 {
			firstLine = block[:nl]
		}
		hdr, _ := matchFailureBlockHeader(firstLine)
		where, title := splitTitlePath(hdr)
		out[i] = FailedTest{Where: where, Title: title}
	}
	return out
}

func pageErrorInLog(text string) string {
	if m := failPageErrorLineRE.FindStringSubmatch(text); m != nil {
		return strings.TrimSpace(m[1])
	}
	if m := failUncaughtPageErrRE.FindStringSubmatch(text); m != nil {
		return strings.TrimSpace(m[1])
	}
	return ""
}

// SpecFilesSelected returns the count of explicit spec files selected by a Playwright command, or nil.
func SpecFilesSelected(command string) *int {
	command = LogicalCommandText(command)
	for _, seg := range CommandSegments(command) {
		if !utilPlaywrightTestSegRE.MatchString(seg.Text) {
			continue
		}
		files := make(map[string]bool)
		flagValue := false
		for _, word := range seg.Args[1:] {
			token := cpUnquotedWord(word)
			if flagValue {
				flagValue = false
				continue
			}
			if strings.HasPrefix(token, "-") {
				flag := token
				hasEq := false
				if eq := strings.IndexByte(token, '='); eq >= 0 {
					flag = token[:eq]
					hasEq = true
				}
				flagValue = !hasEq && failPlaywrightValueFlags[flag]
				continue
			}
			if failSpecFileArgRE.MatchString(token) {
				files[failLineColStripRE.ReplaceAllString(token, "")] = true
				continue
			}
			return nil
		}
		if len(files) > 0 {
			n := len(files)
			return &n
		}
		return nil
	}
	return nil
}

type selectedTestRef struct {
	path string
	line int
}

func selectedTestRefs(command string) []selectedTestRef {
	for _, seg := range CommandSegments(command) {
		if !utilPlaywrightTestSegRE.MatchString(seg.Text) {
			continue
		}
		var refs []selectedTestRef
		flagValue := false
		for _, word := range seg.Args[1:] {
			token := cpUnquotedWord(word)
			if flagValue {
				flagValue = false
				continue
			}
			if strings.HasPrefix(token, "-") {
				flag := token
				hasEq := false
				if eq := strings.IndexByte(token, '='); eq >= 0 {
					flag = token[:eq]
					hasEq = true
				}
				flagValue = !hasEq && failPlaywrightValueFlags[flag]
				continue
			}
			m := failSpecFileLineRefRE.FindStringSubmatch(token)
			if m == nil {
				return nil
			}
			ln, _ := strconv.Atoi(m[2])
			refs = append(refs, selectedTestRef{path: m[1], line: ln})
		}
		if len(refs) > 0 {
			return refs
		}
		return nil
	}
	return nil
}

func sameTestRef(ref selectedTestRef, where string) bool {
	m := failSpecWhereLineRE.FindStringSubmatch(where)
	if m == nil {
		return false
	}
	ln, _ := strconv.Atoi(m[2])
	if ln != ref.line {
		return false
	}
	p := m[1]
	return p == ref.path || strings.HasSuffix(p, "/"+ref.path) || strings.HasSuffix(ref.path, "/"+p)
}

func emptyPageCause(text string, found *RepeatingFailure, command string) *UniversalCause {
	marks := resultMarks(text)
	firstFailure := slices.Index(marks, "✘")
	if firstFailure < 0 || slices.Contains(marks[firstFailure:], "✓") {
		return nil
	}
	blocks := FailureBlocks(text)
	if len(blocks) == 0 {
		return nil
	}
	for _, block := range blocks {
		if !failLocatorWaitRE.MatchString(block) {
			return nil
		}
		if failElementFoundRE.MatchString(block) || failureBudgetMS(block) != nil {
			return nil
		}
	}
	byList := distinctFailedTests(failedTestsFromLog(text))
	byBlock := distinctFailedTests(failureBlockTests(text))
	tests := byList
	if len(byBlock) >= len(byList) {
		tests = byBlock
	}
	if command != "" {
		if selected := selectedTestRefs(command); len(selected) > 0 && len(tests) > 0 {
			allSelected := true
			for _, t := range tests {
				matched := false
				for _, ref := range selected {
					if sameTestRef(ref, t.Where) {
						matched = true
						break
					}
				}
				if !matched {
					allSelected = false
					break
				}
			}
			if allSelected {
				return nil
			}
		}
	}
	if found != nil && found.Message != nil && found.Count >= len(tests) {
		return nil
	}
	if len(tests) < EmptyPageCauseTests {
		return nil
	}
	fileSet := make(map[string]bool)
	var files []string
	for _, t := range tests {
		f := specFileOf(t.Where)
		if f != "" && !fileSet[f] {
			fileSet[f] = true
			files = append(files, f)
		}
	}
	if len(files) < UniversalCauseFiles {
		return nil
	}
	return &UniversalCause{
		Count:              len(tests),
		Files:              files,
		PageRendersNothing: true,
		PageError:          pageErrorInLog(text),
		Tests:              tests,
	}
}

// DetectUniversalCause determines whether a repeating failure (or blank page) is failing the entire suite run.
func DetectUniversalCause(log string, found *RepeatingFailure, command string) *UniversalCause {
	text := failAnsiSGRRE.ReplaceAllString(log, "")
	threshold := UniversalCauseFiles
	if command != "" {
		if sel := SpecFilesSelected(command); sel != nil && *sel < threshold {
			threshold = *sel
		}
	}
	if ep := emptyPageCause(text, found, command); ep != nil {
		return ep
	}
	if found == nil {
		return nil
	}
	fileSet := make(map[string]bool)
	var files []string
	for _, t := range found.Tests {
		f := specFileOf(t.Where)
		if f != "" && !fileSet[f] {
			fileSet[f] = true
			files = append(files, f)
		}
	}
	unreachable := found.Message != nil && failConnectionCauseRE.MatchString(*found.Message) && found.Count >= ConnectionCauseTests
	if !unreachable && len(files) < threshold {
		return nil
	}
	named := max(len(distinctFailedTests(failedTestsFromLog(text))), len(distinctFailedTests(failureBlockTests(text))))
	if found.Count < named {
		return nil
	}
	marks := resultMarks(text)
	firstFailure := slices.Index(marks, "✘")
	if firstFailure < 0 || slices.Contains(marks[firstFailure:], "✓") {
		return nil
	}
	return &UniversalCause{Count: found.Count, Files: files}
}

// EarlyReturnCause returns the universal cause that justifies stopping a running suite early, or nil.
func EarlyReturnCause(found *RepeatingFailure, universal *UniversalCause) *UniversalCause {
	if universal != nil && universal.PageRendersNothing {
		return universal
	}
	if found == nil || found.Message == nil {
		return nil
	}
	return universal
}

// MatchingExcludedTitles returns the request-excluded titles matched by heading.
func MatchingExcludedTitles(heading string, excluded []string) []string {
	norm := func(s string) string {
		return strings.ToLower(strings.TrimSpace(suiteWhitespaceRunRE.ReplaceAllString(s, " ")))
	}
	haystack := norm(heading)
	if haystack == "" {
		return []string{}
	}
	var out []string
	for _, title := range excluded {
		needle := norm(title)
		if needle != "" && strings.Contains(haystack, needle) {
			out = append(out, title)
		}
	}
	if out == nil {
		return []string{}
	}
	return out
}

func flakyTestsDeclared(text string) []FailedTest {
	var tests []FailedTest
	underFlaky := false
	for _, line := range strings.Split(text, "\n") {
		if failFlakyTallyRE.MatchString(line) {
			underFlaky = true
			continue
		}
		if !underFlaky {
			continue
		}
		m := failFlakyHeadingRE.FindStringSubmatch(line)
		if m == nil {
			underFlaky = false
			continue
		}
		where, title := splitTitlePath(strings.TrimRight(m[1], " \t\r─"))
		tests = append(tests, FailedTest{Where: where, Title: title})
	}
	return distinctFailedTests(tests)
}

func groupFailures(log string, excluded []string, pageErrors []CausePageErrors) (causes []FailureCause, ignored []FailedTest, flakyTests []FailedTest) {
	text := failAnsiSGRRE.ReplaceAllString(log, "")
	flakyTests = flakyTestsDeclared(text)
	flakySet := make(map[string]bool, len(flakyTests))
	for _, t := range flakyTests {
		flakySet[testKey(t)] = true
	}
	type msgGroup struct {
		tests          []FailedTest
		evidence       []string
		budgetMS       *int
		kind           RunFailureKind
		precedingClick *PrecedingClick
	}
	byMsg := make(map[string]*msgGroup)
	var msgOrder []string
	var named []FailedTest

	for _, block := range FailureBlocks(text) {
		msg := failureMessage(block)
		if msg == "" {
			continue
		}
		firstLine := block
		if nl := strings.IndexByte(block, '\n'); nl >= 0 {
			firstLine = block[:nl]
		}
		hdr, _ := matchFailureBlockHeader(firstLine)
		where, title := splitTitlePath(hdr)
		t := FailedTest{Where: where, Title: title}
		if flakySet[testKey(t)] {
			continue
		}
		named = append(named, t)
		if len(MatchingExcludedTitles(title, excluded)) > 0 {
			continue
		}
		if g, exists := byMsg[msg]; exists {
			g.tests = append(g.tests, t)
		} else {
			kind := RunFailureAssertion
			if cls := ClassifyRunFailure(block); cls != nil {
				kind = cls.Kind
			}
			msgOrder = append(msgOrder, msg)
			byMsg[msg] = &msgGroup{
				tests:          []FailedTest{t},
				evidence:       failureEvidenceLines(failureBodyLines(block), msg),
				budgetMS:       failureBudgetMS(block),
				kind:           kind,
				precedingClick: completedClickBeforeWait(block),
			}
		}
	}

	showedBy := make(map[string][]string)
	for _, entry := range pageErrors {
		if len(entry.Items) > 0 {
			showedBy[entry.Where] = entry.Items
		}
	}

	for _, msg := range msgOrder {
		g := byMsg[msg]
		tests := distinctFailedTests(g.tests)
		if len(tests) == 0 {
			continue
		}
		var pageShowed []string
		for _, t := range tests {
			if items, ok := showedBy[t.Where]; ok {
				pageShowed = slices.Clone(items)
				break
			}
		}
		m := msg
		ev := g.evidence
		if ev == nil {
			ev = []string{}
		}
		causes = append(causes, FailureCause{
			Message:        &m,
			Seconds:        nil,
			Tests:          tests,
			Evidence:       ev,
			BudgetMS:       g.budgetMS,
			Kind:           g.kind,
			PageShowed:     pageShowed,
			PrecedingClick: g.precedingClick,
		})
	}

	listed := failedTestsFromLog(text)
	named = append(named, listed...)
	claimed := make(map[string]bool)
	proven := make(map[string]bool)
	for _, c := range causes {
		for _, t := range c.Tests {
			claimed[testKey(t)] = true
			proven[retrylessTestKey(t)] = true
		}
	}

	type durGroup struct {
		seconds float64
		tests   []FailedTest
	}
	var byDur []durGroup
	for _, t := range distinctFailedTests(listed) {
		if t.Seconds == nil || claimed[testKey(t)] || flakySet[testKey(t)] || len(MatchingExcludedTitles(t.Title, excluded)) > 0 {
			continue
		}
		band := math.Max(0.5, *t.Seconds*0.05)
		foundIdx := -1
		for i, g := range byDur {
			if math.Abs(g.seconds-*t.Seconds) <= math.Max(band, g.seconds*0.05) {
				foundIdx = i
				break
			}
		}
		if foundIdx >= 0 {
			byDur[foundIdx].tests = append(byDur[foundIdx].tests, t)
		} else {
			byDur = append(byDur, durGroup{seconds: *t.Seconds, tests: []FailedTest{t}})
		}
	}

	for _, g := range byDur {
		var kept []FailedTest
		for _, t := range g.tests {
			if !proven[retrylessTestKey(t)] {
				kept = append(kept, t)
			}
		}
		if len(kept) == 0 {
			continue
		}
		secs := g.seconds
		causes = append(causes, FailureCause{
			Message:  nil,
			Seconds:  &secs,
			Tests:    kept,
			Evidence: []string{},
			Kind:     RunFailureAssertion,
		})
	}

	for _, t := range distinctFailedTests(named) {
		if len(MatchingExcludedTitles(t.Title, excluded)) > 0 {
			ignored = append(ignored, t)
		}
	}

	sort.SliceStable(causes, func(i, j int) bool { return len(causes[i].Tests) > len(causes[j].Tests) })
	return causes, ignored, flakyTests
}

// FailuresByCause groups every non-excluded, non-flaky failure in log by cause.
func FailuresByCause(log string, excluded ...string) []FailureCause {
	causes, _, _ := groupFailures(log, excluded, nil)
	if causes == nil {
		return []FailureCause{}
	}
	return causes
}

func isSelectorTagEnd(b byte) bool {
	return isASCIIWhitespace(b) || b == '.' || b == '#' || b == ':' || b == '[' || b == '>' || b == '+' || b == '~' || b == ',' || b == ')'
}

func matchesTagSelector(selector string, re *regexp.Regexp) bool {
	for _, loc := range re.FindAllStringIndex(selector, -1) {
		if loc[1] == len(selector) || isSelectorTagEnd(selector[loc[1]]) {
			return true
		}
	}
	return false
}

func matchesNavbarClass(selector string) bool {
	for _, loc := range failNavbarClassRE.FindAllStringIndex(selector, -1) {
		if loc[1] == len(selector) || (!isWordCharByte(selector[loc[1]]) && selector[loc[1]] != '-') {
			return true
		}
	}
	return false
}

// DetectRequiredLandmark returns the landmark role required by a CSS/role selector, or "".
func DetectRequiredLandmark(selector string) RequiredLandmark {
	if matchesTagSelector(selector, failNavTagRE) || matchesNavbarClass(selector) || failNavRoleAttrRE.MatchString(selector) {
		return LandmarkNavigation
	}
	if matchesTagSelector(selector, failHeaderTagRE) || failBannerRoleAttrRE.MatchString(selector) {
		return LandmarkBanner
	}
	return ""
}

func routeNamedBySelector(selector string) string {
	for _, re := range []*regexp.Regexp{failHrefFilterSQ, failHrefFilterDQ} {
		for _, m := range re.FindAllStringSubmatch(selector, -1) {
			val := m[1]
			if !strings.HasPrefix(val, "/") || strings.HasPrefix(val, "//") {
				continue
			}
			if idx := strings.IndexAny(val, "?#"); idx >= 0 {
				val = val[:idx]
			}
			if val == "" {
				return "/"
			}
			return val
		}
	}
	return ""
}

type missingLandmarkFailure struct {
	where     string
	landmark  RequiredLandmark
	selectors []string
	route     string
}

func missingLandmarkFailures(text string) []missingLandmarkFailure {
	var out []missingLandmarkFailure
	for _, block := range FailureBlocks(text) {
		firstLine := block
		if nl := strings.IndexByte(block, '\n'); nl >= 0 {
			firstLine = block[:nl]
		}
		hdr, _ := matchFailureBlockHeader(firstLine)
		where, _ := splitTitlePath(hdr)
		words := strings.Join(failureBodyLines(block), "\n")
		seen := make(map[string]bool)
		var needing []string
		addSel := func(s string) {
			if seen[s] {
				return
			}
			seen[s] = true
			if DetectRequiredLandmark(s) != "" {
				needing = append(needing, s)
			}
		}
		for _, re := range []*regexp.Regexp{failQuotedLocatorSQ, failQuotedLocatorDQ} {
			for _, m := range re.FindAllStringSubmatch(words, -1) {
				addSel(m[1])
			}
		}
		for _, re := range []*regexp.Regexp{failQuotedRoleSQ, failQuotedRoleDQ} {
			for _, m := range re.FindAllStringSubmatch(words, -1) {
				addSel(fmt.Sprintf(`[role="%s"]`, m[1]))
			}
		}
		if len(needing) == 0 {
			continue
		}
		landmark := LandmarkBanner
		route := ""
		for _, sel := range needing {
			if DetectRequiredLandmark(sel) == LandmarkNavigation {
				landmark = LandmarkNavigation
			}
			if route == "" {
				route = routeNamedBySelector(sel)
			}
		}
		out = append(out, missingLandmarkFailure{
			where:     where,
			landmark:  landmark,
			selectors: needing,
			route:     route,
		})
	}
	return out
}

func pageSnapshotFor(where string, pageErrors []CausePageErrors) *CausePageErrors {
	for i := range pageErrors {
		if pageErrors[i].Where == where {
			return &pageErrors[i]
		}
	}
	if where != "" {
		for i := range pageErrors {
			if strings.HasSuffix(pageErrors[i].Where, "/"+where) || strings.HasSuffix(where, "/"+pageErrors[i].Where) {
				return &pageErrors[i]
			}
		}
	}
	return nil
}

// MissingHeaderNote detects when multiple failures on one route miss a navigation/banner
// landmark despite populated page snapshots.
func MissingHeaderNote(log string, pageErrors []CausePageErrors) string {
	if len(pageErrors) == 0 {
		return ""
	}
	failures := missingLandmarkFailures(failAnsiSGRRE.ReplaceAllString(log, ""))
	landmarkWords := map[RequiredLandmark]string{
		LandmarkNavigation: "navigation",
		LandmarkBanner:     "header",
	}
	for _, landmark := range []RequiredLandmark{LandmarkNavigation, LandmarkBanner} {
		var needing []missingLandmarkFailure
		for _, f := range failures {
			if f.landmark == landmark {
				needing = append(needing, f)
			}
		}
		if len(needing) < 2 {
			continue
		}
		routeSet := make(map[string]bool)
		var routes []string
		for _, f := range needing {
			if f.route != "" && !routeSet[f.route] {
				routeSet[f.route] = true
				routes = append(routes, f.route)
			}
		}
		if len(routes) != 1 {
			continue
		}
		route := routes[0]
		var group []missingLandmarkFailure
		for _, f := range needing {
			if f.route == "" || f.route == route {
				group = append(group, f)
			}
		}
		if len(group) < 2 {
			continue
		}
		proven := true
		for _, f := range group {
			snap := pageSnapshotFor(f.where, pageErrors)
			if snap == nil || snap.Landmarks == nil || snap.Populated == nil || !*snap.Populated {
				proven = false
				break
			}
			if slices.Contains(snap.Landmarks, string(landmark)) {
				proven = false
				break
			}
		}
		if !proven {
			continue
		}
		selSet := make(map[string]bool)
		var named []string
		for _, f := range group {
			for _, sel := range f.selectors {
				if !selSet[sel] {
					selSet[sel] = true
					named = append(named, "`"+sel+"`")
				}
			}
		}
		list := ""
		if len(named) == 1 {
			list = named[0]
		} else if len(named) > 1 {
			list = strings.Join(named[:len(named)-1], ", ") + " and " + named[len(named)-1]
		}
		return fmt.Sprintf(
			"The `%s` snapshots contain populated main content but no %s landmark. These %s failures share the missing header; check whether the route actually renders its shared header before changing authentication or the header component’s internals.",
			route, landmarkWords[landmark], list,
		)
	}
	return ""
}

func boundedFailureRecap(recap, tail string) string {
	available := ToolResultChars - len(tail)
	if len(recap) <= available {
		return recap + tail
	}
	const marker = "\n… (recap shortened; read the full log for the remaining detail) …\n"
	room := max(0, available-len(marker))
	head := int(float64(room) * 0.6)
	tailStart := max(0, len(recap)-(room-head))
	return trimUTF8(recap, head) + marker + recap[tailStart:] + tail
}

func failureRerunSentence(command, prefix string) string {
	if command == "" {
		return ""
	}
	if len(command) <= FailureCausesChars {
		return prefix + "`" + command + "`"
	}
	return " The narrowed re-run command was omitted to keep the recap within one tool result; use the original invocation restricted to the failing locations."
}

func failureTitlesRecap(titles []string) string {
	var kept []string
	for _, title := range titles {
		candidate := strings.Join(append(slices.Clone(kept), title), ", ")
		if len(candidate) > 700 {
			break
		}
		kept = append(kept, title)
	}
	omitted := len(titles) - len(kept)
	if omitted == 0 {
		return strings.Join(kept, ", ")
	}
	sep := ""
	more := ""
	if len(kept) > 0 {
		sep = ", "
		more = "more "
	}
	noun := "names"
	if omitted == 1 {
		noun = "name"
	}
	return fmt.Sprintf("%s%s… (%d %s%s omitted)", strings.Join(kept, ", "), sep, omitted, more, noun)
}

func failureCauseLine(cause FailureCause, index int) string {
	limit := min(len(cause.Tests), FailureCauseTestsListed)
	tests := make([]string, limit)
	for i := 0; i < limit; i++ {
		if cause.Tests[i].Where != "" {
			tests[i] = cause.Tests[i].Where
		} else {
			tests[i] = cause.Tests[i].Title
		}
	}
	more := ""
	if len(cause.Tests) > len(tests) {
		more = fmt.Sprintf(", … and %d more", len(cause.Tests)-len(tests))
	}
	signature := ""
	if cause.Message != nil {
		sig := *cause.Message
		if cause.BudgetMS != nil {
			sig = signatureWithBudget(sig, *cause.BudgetMS)
		}
		signature = "`" + sig + "`"
	} else {
		secs := 0.0
		if cause.Seconds != nil {
			secs = *cause.Seconds
		}
		signature = fmt.Sprintf("each after ~%gs (a shared duration, not a proven cause)", secs)
	}
	fileSet := make(map[string]bool)
	for _, t := range cause.Tests {
		if f := specFileOf(t.Where); f != "" {
			fileSet[f] = true
		}
	}
	var shortened []string
	for _, line := range cause.Evidence {
		if cause.Message != nil && strings.Contains(*cause.Message, line) {
			continue
		}
		if len(line) > failureEvidenceChars {
			line = trimUTF8(line, failureEvidenceChars-1) + "…"
		}
		shortened = append(shortened, line)
	}
	showed := ""
	if len(cause.PageShowed) > 0 {
		quoted := make([]string, len(cause.PageShowed))
		formVal := false
		for i, t := range cause.PageShowed {
			quoted[i] = "`" + t + "`"
			if failFormValidationRE.MatchString(t) {
				formVal = true
			}
		}
		showed = "\n     the page showed: " + strings.Join(quoted, ", ")
		if formVal {
			showed += " (the action ran before the form’s values had loaded)"
		}
	}
	afterClick := ""
	if cause.PrecedingClick != nil {
		call := cause.PrecedingClick.Call
		if len(call) > failureEvidenceChars {
			call = trimUTF8(call, failureEvidenceChars-1) + "…"
		}
		whereSuffix := ""
		if cause.PrecedingClick.Where != "" {
			whereSuffix = fmt.Sprintf(" (%s)", cause.PrecedingClick.Where)
		}
		afterClick = fmt.Sprintf(
			"\n     The preceding awaited click returned: `%s`%s. If this is an optimistic toggle, its label/class can change while the first request is still pending. Check guards that ignore the next click: disable the control while pending or queue the next intent. Re-test both directions with a delayed first response before redeploying.",
			call, whereSuffix,
		)
	}
	connPrefix := ""
	if cause.Kind == RunFailureConnection {
		connPrefix = "CONNECTION error, not the app’s — "
	}
	testPlural := "s"
	if len(cause.Tests) == 1 {
		testPlural = ""
	}
	filePlural := "s"
	if len(fileSet) == 1 {
		filePlural = ""
	}
	evBlock := ""
	if len(shortened) > 0 {
		evBlock = "\n     " + strings.Join(shortened, " · ")
	}
	return fmt.Sprintf(
		"  %d. %s%s — %d test%s in %d file%s: %s%s%s%s%s",
		index+1, connPrefix, signature, len(cause.Tests), testPlural, len(fileSet), filePlural,
		strings.Join(tests, ", "), more, evBlock, showed, afterClick,
	)
}

func omittedCausesRecap(omitted []FailureCause, run *FailureRunContext, excluded []string) string {
	if len(omitted) == 0 {
		return ""
	}
	var all []string
	for _, c := range omitted {
		if len(c.Tests) == 0 {
			continue
		}
		if c.Tests[0].Where != "" {
			all = append(all, c.Tests[0].Where)
		} else if c.Tests[0].Title != "" {
			all = append(all, c.Tests[0].Title)
		}
	}
	printCmd := func(named []string) string {
		if run != nil && run.Log != "" && len(named) > 0 {
			flags := make([]string, len(named))
			for i, l := range named {
				flags[i] = "-e " + ShellQuote(l)
			}
			return fmt.Sprintf(" Print them: `grep -n -A 40 %s %s`.", strings.Join(flags, " "), ShellQuote(run.Log))
		}
		if run != nil {
			if rerun := RerunOfRunningSuite(*run, named, excluded); rerun != "" {
				return fmt.Sprintf(" Print them by re-running just these: `%s`.", rerun)
			}
		}
		if len(named) == 0 {
			return ""
		}
		return fmt.Sprintf(" Print one with `grep -n -A 40 -e %s <the run's log>`.", ShellQuote(named[0]))
	}
	keep := len(all)
	for {
		named := all[:keep]
		dropped := len(all) - keep
		plural := "s"
		if len(omitted) == 1 {
			plural = ""
		}
		namedPart := ""
		if len(named) > 0 {
			dropNote := ""
			if dropped > 0 {
				dropNote = fmt.Sprintf(" (+%d more, also in the log)", dropped)
			}
			namedPart = ": " + strings.Join(named, ", ") + dropNote
		}
		sentence := fmt.Sprintf(
			"\n  … and %d more cause%s%s — their bodies are past the part of this result the cut keeps.%s",
			len(omitted), plural, namedPart, printCmd(named),
		)
		if len(sentence) <= failureCausesOmitChars || keep <= 1 {
			return sentence
		}
		keep = max(1, keep/2)
	}
}

func everyCauseIsNavigationTimeout(causes []FailureCause) bool {
	if len(causes) == 0 {
		return false
	}
	for _, c := range causes {
		if c.Message == nil || !failPageGotoRE.MatchString(*c.Message) || !failTimeoutWordRE.MatchString(*c.Message) {
			return false
		}
	}
	return true
}

func invalidNavigationConfigNote(causes []FailureCause, run *FailureRunContext, excluded []string) string {
	total := 0
	locSet := make(map[string]bool)
	var locations []string
	for _, c := range causes {
		total += len(c.Tests)
		for _, t := range c.Tests {
			if t.Where != "" && !locSet[t.Where] {
				locSet[t.Where] = true
				locations = append(locations, t.Where)
			}
		}
	}
	config := ""
	if run != nil {
		config = run.Config
	}
	namedConfig := false
	if run != nil {
		for _, seg := range CommandSegments(LogicalCommandText(run.Command)) {
			if failPlaywrightPkgRE.MatchString(seg.Program) && NamesSuiteConfig(seg.Text) {
				namedConfig = true
				break
			}
		}
	}
	cmd := ""
	if run != nil && config != "" && !namedConfig {
		cmd = RerunOfRunningSuite(*run, locations, excluded)
		if cmd == "" {
			cmd = WithSuiteConfig(run.Command, config)
		}
	}
	lead := fmt.Sprintf("Every one of these %d failures is the same navigation configuration failure: ", total)
	if total == 1 {
		lead = "This failure is a navigation configuration failure: "
	}
	cfgNote := "The failure output does not establish whether a config was loaded; Playwright may discover one without a `--config` flag. "
	if namedConfig {
		cfgNote = "The command already names a Playwright config; the error does not establish that it was omitted or that its base URL was unset. "
	} else if config != "" {
		cfgNote = fmt.Sprintf("A previously recorded config is `%s`; a diagnostic rerun with it is below. ", config)
	}
	failingList := ""
	if cmd != "" && len(cmd) > FailureCausesChars && len(locations) > 0 {
		failingList = fmt.Sprintf("Failing tests: %s. ", strings.Join(locations, ", "))
	}
	return boundedFailureRecap(
		lead+"Playwright reported `Cannot navigate to invalid URL` before loading the requested page. "+
			"Check the test's navigation URL, the runner's effective `use.baseURL` and its target environment. "+
			cfgNote+failingList,
		failureRerunSentence(cmd, "Send exactly this: "),
	)
}

// FailureCausesNote returns a bounded one-line-per-cause diagnostic recap for a suite run, or "".
func FailureCausesNote(
	log string,
	excluded []string,
	run *FailureRunContext,
	pageErrors []CausePageErrors,
	regressedSpecs []string,
	displayedLog ...string,
) string {
	disp := log
	if len(displayedLog) > 0 {
		disp = displayedLog[0]
	}
	causes, ignored, flaky := groupFailures(log, excluded, pageErrors)
	total := 0
	var timedOut []FailureCause
	for _, c := range causes {
		total += len(c.Tests)
		if c.BudgetMS != nil {
			timedOut = append(timedOut, c)
		}
	}
	if total == 0 || (len(timedOut) == 0 && total == 1 && len(log) <= ToolResultChars && disp == log) {
		return ""
	}
	allInvalidNav := true
	for _, c := range causes {
		if c.Message == nil || !failInvalidNavURLRE.MatchString(*c.Message) {
			allInvalidNav = false
			break
		}
	}
	if allInvalidNav {
		return invalidNavigationConfigNote(causes, run, excluded)
	}

	locSet := make(map[string]bool)
	var locations []string
	for _, c := range causes {
		for _, t := range c.Tests {
			if t.Where != "" && !locSet[t.Where] {
				locSet[t.Where] = true
				locations = append(locations, t.Where)
			}
		}
	}
	for _, spec := range regressedSpecs {
		if spec != "" && !locSet[spec] {
			locSet[spec] = true
			locations = append(locations, spec)
		}
	}

	rerun := ""
	if run != nil {
		rerun = RerunOfRunningSuite(*run, locations, excluded)
	}

	if netErr := failNetworkErrTextRE.FindString(log); netErr != "" && everyCauseIsNavigationTimeout(causes) {
		plural := "s"
		if total == 1 {
			plural = ""
		}
		detail := " (what the run hit, and why it refused the connection)"
		if netErr == "net::ERR_CONTENT_DECODING_FAILED" {
			detail = ": a body whose gzip `content-encoding` no longer matches its bytes does this, and a " +
				"`vite preview` over a build must be started with " +
				"`MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`"
		}
		locPart := ""
		if len(locations) > 0 {
			locPart = ". Failing tests: " + strings.Join(locations, ", ") + "."
		}
		return boundedFailureRecap(
			fmt.Sprintf("%d failure%s in this run, and every one is a `page.goto` that never loaded while the browser reported `%s` — the document request itself failed, so none of these is the app’s code or a selector. Fix the server first%s%s",
				total, plural, netErr, detail, locPart),
			failureRerunSentence(rerun, ". Then send exactly this: "),
		)
	}

	ignoredTitles := uniqueNonEmptyTitles(ignored, true)
	flakyTitles := uniqueNonEmptyTitles(flaky, false)

	var connections []FailureCause
	for _, c := range causes {
		if c.Kind == RunFailureConnection {
			connections = append(connections, c)
		}
	}
	if len(causes) > 0 && len(connections) == len(causes) {
		atSet := make(map[string]bool)
		var at []string
		for _, c := range connections {
			for _, t := range c.Tests {
				if t.Where != "" && !atSet[t.Where] {
					atSet[t.Where] = true
					at = append(at, t.Where)
				}
			}
		}
		plural := "s"
		if total == 1 {
			plural = ""
		}
		atSuffix := ""
		if len(at) > 0 {
			atSuffix = ": " + strings.Join(at, ", ")
		}
		fileWord := "files"
		pronoun := "they are"
		if len(at) == 1 {
			fileWord = "file"
			pronoun = "it is"
		}
		return boundedFailureRecap(
			fmt.Sprintf("%d failure%s in this run, and every one is a CONNECTION error — the requests never reached the app, so nothing here is an app-code cause%s. Send the same %s once more as %s; if the failure repeats, read the app's own log (`read_logs`) — a connection error is never a handler shape, a header or CORS.",
				total, plural, atSuffix, fileWord, pronoun),
			"",
		)
	}

	clipped := failClippedHeaderRE.FindStringSubmatch(log)
	missingHeader := MissingHeaderNote(log, pageErrors)
	header := ""
	if missingHeader != "" {
		header = missingHeader + "\n"
	}
	if len(timedOut) > 0 {
		if clipped != nil {
			header += "These are the failures in the retained tail of the run. "
		}
		header += "Playwright exhausted the whole-test time limit. The final operation shows where it stopped. " +
			"Re-run the timed-out tests on the same target with the original settings after this walk finishes. " +
			"If a timeout repeats, inspect the native step timings before editing for it."
		if len(timedOut) < len(causes) {
			header += " Use the other failures below to guide repairs.\n"
		} else {
			header += "\n"
		}
	} else if clipped != nil {
		plural := "s"
		if total == 1 {
			plural = ""
		}
		connClause := ""
		if len(connections) > 0 {
			connClause = " the app’s code can produce, and re-send the connection error once as it is"
		}
		header += fmt.Sprintf("%d failure%s in the LAST part of this run’s log — its first %s %s were clipped, so a cause that failed earlier is missing here. Fix every cause below%s, and read the whole run log before concluding:\n",
			total, plural, clipped[1], clipped[2], connClause)
	} else if total == 1 {
		header += "1 failure in this run — fix this cause before the next deploy:\n"
	} else {
		connClause := " before the next deploy"
		if len(connections) > 0 {
			connClause = " the app’s code can produce, and re-send the connection error once as it is"
		}
		header += fmt.Sprintf("%d failures in this run, grouped by cause — fix every cause below%s:\n", total, connClause)
	}

	rerunPrompt := " Re-run just these once they are fixed: "
	if len(timedOut) > 0 {
		if len(timedOut) == len(causes) && len(regressedSpecs) == 0 {
			rerunPrompt = " Run the timed-out checks once more with "
		} else {
			rerunPrompt = " After diagnosing the timeouts and repairing any other failures, verify with "
		}
	}
	tail := failureRerunSentence(rerun, rerunPrompt)
	if len(flakyTitles) > 0 {
		tail += " Flaky (failed once, passed on the config retry — the runner counts these as flaky, not as failures): " + failureTitlesRecap(flakyTitles) + "."
	}
	if len(ignoredTitles) > 0 {
		tail += " Ignored (excluded by the request): " + failureTitlesRecap(ignoredTitles) + "."
	}
	if len(connections) > 0 {
		tail += " The connection error is not app code: send that file once more as it is, and if it repeats, read the app's own log (`read_logs`) — it never reached the app."
	}

	room := min(FailureCausesChars, ToolResultChars-len(header)-len(tail)-failureCausesOmitChars)
	var lines []string
	used := 0
	for _, cause := range causes {
		if len(lines) >= FailureCausesListed {
			break
		}
		line := failureCauseLine(cause, len(lines))
		if len(lines) > 0 && used+len(line)+1 > room {
			break
		}
		lines = append(lines, line)
		used += len(line) + 1
	}
	recap := header + strings.Join(lines, "\n") + omittedCausesRecap(causes[len(lines):], run, excluded)
	return boundedFailureRecap(recap, tail)
}

func uniqueNonEmptyTitles(tests []FailedTest, preferTitle bool) []string {
	seen := make(map[string]bool)
	var out []string
	for _, t := range tests {
		v := t.Where
		if preferTitle {
			if t.Title != "" {
				v = t.Title
			}
		} else if v == "" {
			v = t.Title
		}
		if v != "" && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	return out
}

// RerunOfRunningSuite builds the narrowed rerun command for a running or finished Playwright suite.
func RerunOfRunningSuite(run FailureRunContext, locations []string, excluded []string) string {
	if len(locations) == 0 {
		return ""
	}
	scoped := ScopedRerunCommand(
		run.Command,
		locations,
		excluded,
		run.Config,
		run.Cwd,
		run.Env,
		&ScopedRerunOptions{SuiteSettings: SuiteCommandTarget(run.Command) != "local"},
	)
	if scoped == run.Command {
		return ""
	}
	if run.Cwd == "" {
		return scoped
	}
	for _, seg := range CommandSegments(WithoutHeredocs(run.Command)) {
		if seg.Program == "cd" {
			return scoped
		}
	}
	return fmt.Sprintf("cd %s && %s", ShellQuote(run.Cwd), scoped)
}

func formatFailedTestRows(tests []FailedTest) string {
	rows := make([]string, len(tests))
	for i, t := range tests {
		var parts []string
		if t.Where != "" {
			parts = append(parts, t.Where)
		}
		if t.Title != "" {
			parts = append(parts, t.Title)
		}
		suffix := ""
		if t.Seconds != nil {
			suffix = fmt.Sprintf(" (%gs)", *t.Seconds)
		}
		rows[i] = "  ✘ " + strings.Join(parts, " › ") + suffix
	}
	return strings.Join(rows, "\n")
}

// RepeatingFailureNote formats the mid-run diagnostic note for a repeating failure (or universal stop).
func RepeatingFailureNote(found RepeatingFailure, o RepeatingFailureNoteOptions) string {
	listed := found.Tests
	if len(listed) > RepeatingFailureListed {
		listed = listed[:RepeatingFailureListed]
	}
	rows := formatFailedTestRows(listed)
	more := ""
	if found.Count > len(listed) {
		more = fmt.Sprintf("\n  … and %d more", found.Count-len(listed))
	}
	isCause := found.Message != nil
	signature := ""
	if isCause {
		signature = fmt.Sprintf("every one with `%s`", *found.Message)
	} else {
		secs := 0.0
		if found.Seconds != nil {
			secs = *found.Seconds
		}
		signature = fmt.Sprintf("each after ~%gs — the same duration to within half a second", secs)
	}
	firstAt := ""
	if len(found.Tests) > 0 {
		firstAt = found.Tests[0].Where
	}
	rerun := ""
	if firstAt != "" && o.Run != nil {
		rerun = RerunOfRunningSuite(*o.Run, []string{firstAt}, nil)
	}
	aRunIsInTheWay := true
	if o.Run != nil {
		measured := SuiteCommandTarget(o.Run.Command)
		candTarget := measured
		if rerun != "" {
			candTarget = SuiteCommandTarget(rerun)
		}
		inTheWay := FirstSuiteRunInTheWay(candTarget, []SuiteRunInFlight{{RunsSuite: true, Target: measured}})
		aRunIsInTheWay = inTheWay != nil
	}
	reproduce := ""
	if firstAt != "" {
		reproduce = fmt.Sprintf(
			" Read `%s` and the code it drives now, and fix it: nothing may run against this app while the run walks — a second run against the same app and database is refused — so run it alone once the run has ended.",
			firstAt,
		)
	}
	thenRun := ""
	if aRunIsInTheWay && rerun != "" {
		thenRun = "\nSend this once the run ends:\n  " + rerun
	}
	where := fmt.Sprintf("task %s, log %s", o.TaskID, o.Log)

	if stop := EarlyReturnCause(&found, o.Universal); stop != nil {
		shortFiles := make([]string, len(stop.Files))
		for i, f := range stop.Files {
			shortFiles[i] = shortSpecFile(f)
		}
		shown := strings.Join(shortFiles[:min(4, len(shortFiles))], ", ")
		moreFiles := ""
		if len(shortFiles) > 4 {
			moreFiles = fmt.Sprintf(", … and %d more", len(shortFiles)-4)
		}
		span := ""
		if len(shortFiles) > 0 {
			plural := "s"
			if len(shortFiles) == 1 {
				plural = ""
			}
			span = fmt.Sprintf(" — across %d file%s (%s%s)", len(shortFiles), plural, shown, moreFiles)
		}
		if stop.PageRendersNothing {
			srcTests := stop.Tests
			if len(srcTests) == 0 {
				srcTests = found.Tests
			}
			pageTests := srcTests[:min(len(srcTests), RepeatingFailureListed)]
			pageRows := formatFailedTestRows(pageTests)
			moreFailures := ""
			if stop.Count > len(pageTests) {
				moreFailures = fmt.Sprintf("\n  … and %d more", stop.Count-len(pageTests))
			}
			pageErr := ""
			if stop.PageError != "" {
				pageErr = fmt.Sprintf(" The page itself threw: `%s`.", stop.PageError)
			}
			return fmt.Sprintf(
				"Every test this run has walked so far has failed at its first locator — all %d of them%s, with nothing passing since the first:\n%s%s\nEach is waiting for an element the page never painted, so one cause explains all of them: the app is rendering NOTHING — its bundle throws while it loads, or it never mounts.%s Every remaining test will fail the same way too, so walking the rest of this run only repeats this one cause. Stop it and fix that cause first: `exec_command: %s`, then run the whole suite again. It is still going (%s).%s",
				stop.Count, span, pageRows, moreFailures, pageErr, o.Stop, where, reproduce,
			)
		}
		return fmt.Sprintf(
			"Every test this run has walked so far has failed the same way — all %d of them, %s%s, with nothing passing since the first:\n%s%s\nEvery remaining test will fail the same way too, so walking the rest of this run only repeats this one cause. Stop it and fix that cause first: `exec_command: %s`, then run the whole suite again. It is still going (%s).%s",
			found.Count, signature, span, rows, more, o.Stop, where, reproduce,
		)
	}

	keepGoing := fmt.Sprintf(
		"Let the rest of the run finish — it is the only thing that will name the causes that are NOT this one, and a run stopped at its first repeating cause costs a second whole run to find them. It is still going (%s).",
		where,
	)
	if isCause {
		action := "Start fixing it now, while the run keeps walking."
		if o.EditsInvalidateRun {
			action = "Work out the fix now: apply it when the run ends, not while it walks."
		}
		return fmt.Sprintf(
			"%d different tests in this run have already failed the same way — %s — so one cause is repeating:\n%s%s\n%s%s %s%s",
			found.Count, signature, rows, more, action, reproduce, keepGoing, thenRun,
		)
	}
	secs := 0.0
	if found.Seconds != nil {
		secs = *found.Seconds
	}
	action := "Start on them now, while the run keeps walking."
	if o.EditsInvalidateRun {
		action = "Work out the fixes now: apply them when the run ends, not while it walks."
	}
	return fmt.Sprintf(
		"%d different tests in this run each failed after ~%gs — the same duration to within half a second. A shared duration is a lead, not a cause: a suite whose config sets a timeout spends that timeout on every failure that waits for anything, so different missing elements land on the same number. Read these failures before fixing one of them:\n%s%s\n%s%s %s%s",
		found.Count, secs, rows, more, action, reproduce, keepGoing, thenRun,
	)
}
