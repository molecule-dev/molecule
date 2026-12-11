package aitools

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"math"
	"net/url"
	"os"
	posixpath "path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	reOwnTaskLine   = regexp.MustCompile(`(?m)^MOL_OWN_TASK (\S+)$`)
	reTaskStateHdr  = regexp.MustCompile(`^MOL_TASK_STATE (alive|gone|unknown)$`)
	reTaskExitHdr   = regexp.MustCompile(`^MOL_TASK_EXIT (\d+)$`)
	reOutputExit    = regexp.MustCompile(`(?:^|\n)EXIT=(\d+)\s*$`)
	reTallyLinePW   = regexp.MustCompile(`^\d+\s+(?:passed|failed|flaky|skipped|interrupted|timed out|did not run)\b`)
	reTallyLineVT   = regexp.MustCompile(`^Tests\s+.+\(\d+\)$`)
	reTallyLineHurl = regexp.MustCompile(`\bExecuted files:\s*\d+`)
	reLogProgress   = regexp.MustCompile(`\[(\d+)/(\d+)\]`)
	reWalkStart     = regexp.MustCompile(`(?m)^[ \t]*Running \d+ tests?\b`)
	reTallyStatus   = regexp.MustCompile(`(?m)^[ \t]*(\d+)[ \t]+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b[^\n]*`)
	reFinishedTally = regexp.MustCompile(`(?m)\b\d+[ \t]+(?:passed|failed)[ \t]+\(\d+(?:\.\d+)?(?:ms|s|m|h)\)|^[ \t]*\d+[ \t]+flaky\b|^[ \t]*Executed files:`)
)

func stuckAfterMS() int64 {
	if raw := os.Getenv("MOL_AI_BG_STUCK_AFTER_MS"); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 {
			return n
		}
	}
	return 5 * 60 * 1000
}

func repeatingCauseLookMS() int64 {
	if raw := os.Getenv("MOL_AI_BG_CAUSE_LOOK_MS"); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 {
			return n
		}
	}
	return 10_000
}

func newBGTaskID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	suffix := hex.EncodeToString(b[:])[:6]
	return fmt.Sprintf("mol-bg-%s-%s", strconv.FormatInt(time.Now().UnixMilli(), 36), suffix)
}

func newPWReportID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	suffix := hex.EncodeToString(b[:])[:6]
	return fmt.Sprintf("/tmp/mol-pw-%s-%s%s", strconv.FormatInt(time.Now().UnixMilli(), 36), suffix, PlaywrightReportSuffix)
}

func exitCodeIn(raw string) *int {
	trimmed := strings.TrimSpace(raw)
	if !reAllDigits.MatchString(trimmed) {
		return nil
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil {
		return nil
	}
	return &n
}

func ownedTaskIDs(ctx context.Context, backend ExecutionBackend, ids []string) map[string]bool {
	owned := make(map[string]bool)
	bgTasks.mu.Lock()
	var launched map[string]bool
	if key, ok := backendMapKey(backend); ok {
		launched = bgTasks.launchedByBackend[key]
	}
	var rest []string
	seenRest := make(map[string]bool)
	for _, id := range ids {
		if launched != nil && launched[id] {
			owned[id] = true
			continue
		}
		if !seenRest[id] && reTaskID.MatchString(id) {
			seenRest[id] = true
			rest = append(rest, id)
		}
	}
	bgTasks.mu.Unlock()
	if len(rest) == 0 {
		return owned
	}
	cmd := fmt.Sprintf(
		`for i in %s; do { [ -e /tmp/$i.sh ] || [ -e /tmp/$i.log ] || [ -e /tmp/$i.pid ]; } && echo "MOL_OWN_TASK $i"; done; echo MOL_OWN_TASKS_END`,
		strings.Join(rest, " "),
	)
	r, err := backend.Run(ctx, cmd, &ExecOptions{Timeout: 5_000})
	if err != nil || !strings.Contains(r.Stdout, "MOL_OWN_TASKS_END") {
		if len(owned) > 0 {
			return owned
		}
		return nil
	}
	for _, m := range reOwnTaskLine.FindAllStringSubmatch(r.Stdout, -1) {
		if seenRest[m[1]] {
			owned[m[1]] = true
		}
	}
	return owned
}

func suiteExitCodeNote(placement SuiteRunPipelinePlacement, reported *int) string {
	if placement.Unplaced {
		if reported == nil {
			return unplacedPipedNote
		}
		return unplacedKeptNote
	}
	if reported == nil {
		return filteredExitNote
	}
	return ""
}

type taskEndStateResult struct {
	ended    bool
	exitCode *int
}

func taskStateCommand(taskID, own string) string {
	tail := "true"
	if own != "" {
		tail = fmt.Sprintf("tail -c %d %s 2>/dev/null", taskOutputEndBytes, ShellQuote(own))
	}
	return fmt.Sprintf(
		`P=$(cat /tmp/%s.pid 2>/dev/null); if [ -z "$P" ] || [ ! -f /tmp/%s.sh ]; then S=unknown; elif kill -0 "$P" 2>/dev/null; then S=alive; else S=gone; fi; c=$(cat /tmp/%s.exit 2>/dev/null); case "$c" in ''|*[!0-9]*) X=unknown;; *) X=$c;; esac; echo MOL_TASK_STATE "$S"; echo MOL_TASK_EXIT "$X"; %s`,
		taskID, taskID, taskID, tail,
	)
}

func outputEnding(text string) taskEndStateResult {
	trimmed := strings.TrimRight(text, " \t\r\n")
	if trimmed == "" {
		return taskEndStateResult{}
	}
	if m := reOutputExit.FindStringSubmatch(trimmed); m != nil {
		n, _ := strconv.Atoi(m[1])
		return taskEndStateResult{ended: true, exitCode: &n}
	}
	lastLine := trimmed
	if idx := strings.LastIndexByte(trimmed, '\n'); idx >= 0 {
		lastLine = trimmed[idx+1:]
	}
	lastLine = strings.TrimSpace(lastLine)
	if !reTallyLinePW.MatchString(lastLine) && !reTallyLineVT.MatchString(lastLine) && !reTallyLineHurl.MatchString(lastLine) {
		return taskEndStateResult{}
	}
	sum := SummarizeSuite(trimmed)
	return taskEndStateResult{ended: sum != nil && sum.Finished}
}

func taskEndState(ctx context.Context, backend ExecutionBackend, taskID string) taskEndStateResult {
	bgTasks.mu.Lock()
	own := bgTasks.outputFileByTask[taskID]
	detached := bgTasks.detachedByTask[taskID]
	bgTasks.mu.Unlock()

	r, err := backend.Run(ctx, taskStateCommand(taskID, own), &ExecOptions{Timeout: 5_000})
	if err != nil {
		return taskEndStateResult{}
	}
	rawLines := strings.Split(r.Stdout, "\n")
	for i := range rawLines {
		rawLines[i] = strings.TrimSuffix(rawLines[i], "\r")
	}
	state := "unknown"
	if len(rawLines) > 0 {
		if m := reTaskStateHdr.FindStringSubmatch(rawLines[0]); m != nil {
			state = m[1]
		}
	}
	var reported *int
	if len(rawLines) > 1 {
		if m := reTaskExitHdr.FindStringSubmatch(rawLines[1]); m != nil {
			n, _ := strconv.Atoi(m[1])
			reported = &n
		}
	}
	tail := ""
	if len(rawLines) > 2 {
		tail = strings.Join(rawLines[2:], "\n")
	}
	ownEnding := outputEnding(tail)
	if ownEnding.ended && (ownEnding.exitCode != nil || state == "gone") {
		return ownEnding
	}
	if !detached && reported != nil && state == "gone" {
		return taskEndStateResult{ended: true, exitCode: reported}
	}
	if !detached && state == "gone" {
		return taskEndStateResult{ended: true}
	}
	return taskEndStateResult{}
}

func durationText(ms int64) string {
	s := max(int64(0), int64(math.Round(float64(ms)/1000)))
	mins := s / 60
	if s < 90 {
		return fmt.Sprintf("%d s", s)
	}
	if s%60 != 0 {
		return fmt.Sprintf("%d min %d s", mins, s%60)
	}
	return fmt.Sprintf("%d min", mins)
}

func taskStartedAt(taskID string) (int64, bool) {
	parts := strings.Split(taskID, "-")
	if len(parts) < 3 {
		return 0, false
	}
	stamp, err := strconv.ParseInt(parts[2], 36, 64)
	if err != nil {
		return 0, false
	}
	now := time.Now().UnixMilli()
	if stamp > now-24*3600_000 && stamp < now+60_000 {
		return stamp, true
	}
	return 0, false
}

func logProgress(logText string) (done, total int, ok bool) {
	matches := reLogProgress.FindAllStringSubmatch(logText, -1)
	if len(matches) == 0 {
		return 0, 0, false
	}
	last := matches[len(matches)-1]
	d, err1 := strconv.Atoi(last[1])
	t, err2 := strconv.Atoi(last[2])
	if err1 != nil || err2 != nil || t <= 0 || d < 0 || d > t {
		return 0, 0, false
	}
	return d, t, true
}

func secondSuiteWalk(slice string) string {
	headers := reWalkStart.FindAllStringIndex(slice, -1)
	if len(headers) == 0 {
		return ""
	}
	headerIdx := headers[len(headers)-1][0]
	fin := reFinishedTally.FindStringIndex(slice)
	if fin == nil || fin[0] > headerIdx {
		return ""
	}
	type tallyEntry struct {
		at   int
		text string
	}
	seen := make(map[string]tallyEntry)
	for _, m := range reTallyStatus.FindAllStringSubmatchIndex(slice, -1) {
		if m[0] >= headerIdx {
			continue
		}
		status := slice[m[4]:m[5]]
		txt := strings.TrimSpace(reWhitespaceCollapse.ReplaceAllString(slice[m[0]:m[1]], " "))
		seen[status] = tallyEntry{at: m[0], text: txt}
	}
	entries := make([]tallyEntry, 0, len(seen))
	for _, v := range seen {
		entries = append(entries, v)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].at < entries[j].at })
	parts := make([]string, len(entries))
	for i, e := range entries {
		parts[i] = e.text
	}
	if len(parts) == 0 {
		return "its closing tally"
	}
	return strings.Join(parts, " / ")
}

type waitProgressInput struct {
	taskID        string
	slice         string
	stillWriting  bool
	bytes         *int
	ceilingMS     int64
	waitedMS      int64
	observationMS int64
}

func waitProgressClauses(o waitProgressInput) []string {
	startedAt, hasStart := taskStartedAt(o.taskID)
	var sinceStart int64
	var clauses []string
	if !hasStart {
		clauses = append(clauses, "it has been running at least "+durationText(o.waitedMS))
	} else {
		sinceStart = max(int64(0), time.Now().UnixMilli()-startedAt)
		clauses = append(clauses, "it has been running "+durationText(sinceStart))
	}
	secondWalk := secondSuiteWalk(o.slice)
	if o.observationMS >= taskPollMS && secondWalk == "" {
		if o.stillWriting && o.bytes != nil {
			clauses = append(clauses, fmt.Sprintf("its output is still growing (%d bytes) — slow, not stuck", *o.bytes))
		} else if o.bytes != nil {
			clauses = append(clauses, fmt.Sprintf("its log has not grown during this wait (%d bytes)", *o.bytes))
		}
	}
	if secondWalk != "" {
		clauses = append(clauses, fmt.Sprintf(
			"the first walk in this command has finished (%s); the command started a second run in this command; collect its result to compare the executions",
			secondWalk,
		))
	}
	if secondWalk == "" {
		if done, total, ok := logProgress(o.slice); ok {
			clauses = append(clauses, fmt.Sprintf("its log is at %d of %d", done, total))
			if hasStart && done > 0 && done < total && o.ceilingMS > 0 {
				leftMS := int64(math.Round(float64(sinceStart) * float64(total-done) / float64(done)))
				if leftMS <= o.ceilingMS {
					clauses = append(clauses, fmt.Sprintf("about %s left at that rate — one more wait covers it", durationText(leftMS)))
				} else {
					waits := int(math.Ceil(float64(leftMS) / float64(o.ceilingMS)))
					clauses = append(clauses, fmt.Sprintf("about %s left at that rate (%d more waits)", durationText(leftMS), waits))
				}
			}
		}
	}
	return clauses
}

func runningNote(clauses []string) string {
	if len(clauses) == 0 {
		return ""
	}
	joined := strings.Join(clauses, "; ")
	return strings.ToUpper(joined[:1]) + joined[1:] + "."
}

type bgTaskStateResult struct {
	note  string
	slice string
}

func recentTaskIDs(limit int) []string {
	bgTasks.mu.Lock()
	defer bgTasks.mu.Unlock()
	if len(bgTasks.runOrder) <= limit {
		out := make([]string, len(bgTasks.runOrder))
		copy(out, bgTasks.runOrder)
		return out
	}
	out := make([]string, limit)
	copy(out, bgTasks.runOrder[len(bgTasks.runOrder)-limit:])
	return out
}

func backgroundTaskState(ctx context.Context, backend ExecutionBackend, command string, seconds float64, ceilingMS int64) *bgTaskStateResult {
	recent := recentTaskIDs(64)
	if len(recent) == 0 {
		return nil
	}
	owned := ownedTaskIDs(ctx, backend, recent)
	if len(owned) == 0 {
		return nil
	}
	var ids []string
	for _, id := range recent {
		if owned[id] {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	exitCodeOf := func(id string) *int {
		raw, err := backend.ReadFile(ctx, fmt.Sprintf("/tmp/%s.exit", id))
		if err != nil {
			return nil
		}
		return exitCodeIn(raw)
	}
	names := func(id string) bool {
		if strings.Contains(command, fmt.Sprintf("/tmp/%s.log", id)) {
			return true
		}
		bgTasks.mu.Lock()
		own := bgTasks.outputFileByTask[id]
		bgTasks.mu.Unlock()
		return own != "" && strings.Contains(command, own)
	}
	type targetState struct {
		id       string
		ended    bool
		exitCode *int
	}
	stateOf := func(id string) targetState {
		bgTasks.mu.Lock()
		detached := bgTasks.detachedByTask[id]
		bgTasks.mu.Unlock()
		if !detached {
			if code := exitCodeOf(id); code != nil {
				return targetState{id: id, ended: true, exitCode: code}
			}
		}
		st := taskEndState(ctx, backend, id)
		return targetState{id: id, ended: st.ended, exitCode: st.exitCode}
	}
	newestFirst := make([]string, len(ids))
	for i := range ids {
		newestFirst[i] = ids[len(ids)-1-i]
	}
	var target *targetState
	for _, id := range newestFirst {
		if names(id) {
			st := stateOf(id)
			target = &st
			break
		}
	}
	if target == nil {
		lim := min(len(newestFirst), 8)
		for i := 0; i < lim; i++ {
			st := stateOf(newestFirst[i])
			if !st.ended {
				target = &st
				break
			}
		}
	}
	if target == nil {
		return nil
	}
	bgTasks.mu.Lock()
	own := bgTasks.outputFileByTask[target.id]
	bgTasks.mu.Unlock()
	slice := ""
	sliceCmd := RunningOutputSliceCommand(fmt.Sprintf("/tmp/%s.log", target.id))
	if own != "" {
		sliceCmd = RunningOutputSliceCommand(fmt.Sprintf("/tmp/%s.log", target.id), own)
	}
	if r, err := backend.Run(ctx, sliceCmd, &ExecOptions{Timeout: 5_000}); err == nil {
		slice = r.Stdout
	}
	secondsText := fmt.Sprintf("Did not sleep %d s: background task `%s`", int(math.Round(seconds)), target.id)
	failuresClause := ""
	if strings.TrimSpace(slice) != "" {
		failuresClause = "; the failures already in its log are in outputSoFar"
	}
	if !target.ended {
		facts := waitProgressClauses(waitProgressInput{
			taskID:        target.id,
			slice:         slice,
			stillWriting:  false,
			bytes:         nil,
			ceilingMS:     ceilingMS,
			waitedMS:      0,
			observationMS: 0,
		})
		return &bgTaskStateResult{
			note:  fmt.Sprintf("%s is live (%s)%s — `wait_for_task %s` returns its result the moment it ends.", secondsText, strings.Join(facts, "; "), failuresClause, target.id),
			slice: slice,
		}
	}
	progress := ""
	if done, total, ok := logProgress(slice); ok {
		progress = fmt.Sprintf(", at %d of %d in its log", done, total)
	}
	endedFailures := ""
	if strings.TrimSpace(slice) != "" {
		endedFailures = "; the failures in its log are in outputSoFar"
	}
	verdict := "no exit code — its process is gone and its output recorded none"
	if target.exitCode != nil {
		verdict = fmt.Sprintf("exit code %d", *target.exitCode)
	}
	return &bgTaskStateResult{
		note:  fmt.Sprintf("%s had already ended (%s)%s%s — `wait_for_task %s` returns its result now.", secondsText, verdict, progress, endedFailures, target.id),
		slice: slice,
	}
}

type suiteBudgetOutcome struct {
	pinned []string
	config string
	values map[string]string
	drift  map[string]SuiteBudgetDrift
}

func suiteBudgetField(outcome suiteBudgetOutcome) map[string]any {
	field := make(map[string]any)
	if len(outcome.pinned) > 0 {
		pinnedCopy := make([]string, len(outcome.pinned))
		copy(pinnedCopy, outcome.pinned)
		field["pinned"] = pinnedCopy
	}
	if outcome.config != "" {
		field["config"] = outcome.config
	}
	values := make(map[string]string)
	if outcome.config != "" {
		for k, v := range outcome.values {
			values[k] = v
		}
	}
	if len(values) > 0 {
		field["values"] = values
	}
	carried := make(map[string]bool)
	for _, flag := range outcome.pinned {
		trimmed := strings.TrimPrefix(flag, "--")
		key := strings.SplitN(trimmed, "=", 2)[0]
		carried[key] = true
	}
	for k := range values {
		carried[k] = true
	}
	drift := make(map[string]SuiteBudgetDrift)
	for k, v := range outcome.drift {
		if !carried[k] {
			drift[k] = v
		}
	}
	if len(drift) > 0 {
		field["drift"] = drift
	}
	if len(field) == 0 {
		return nil
	}
	return field
}

func (tb *toolBuilder) finishedFailureCauses(ctx context.Context, output string, run *FailureRunContext) string {
	var excluded []string
	if tb.config.ExcludedTestTitles != nil {
		excluded = tb.config.ExcludedTestTitles()
	}
	note := FailureCausesNote(output, excluded, run, nil, nil)
	if note == "" {
		return ""
	}
	if run != nil && tb.config.RequiredSuiteEnv != nil {
		if env, err := tb.config.RequiredSuiteEnv(ctx, run.Command, run.Cwd); err == nil && len(env) > 0 {
			withEnv := *run
			withEnv.Env = env
			note = FailureCausesNote(output, excluded, &withEnv, nil, nil)
		}
	}
	if note == "" {
		return ""
	}
	return tb.sanitizeOutput(note)
}

func applyFinishedNotes(out map[string]any, notes []string, causes string) {
	var present []string
	for _, n := range notes {
		if n != "" {
			present = append(present, n)
		}
	}
	if len(present) == 0 {
		return
	}
	joined := strings.Join(present, " ")
	if causes != "" && len(joined) > ToolResultChars {
		out["note"] = causes
		var rest []string
		for _, n := range present {
			if n != causes {
				rest = append(rest, n)
			}
		}
		if len(rest) > 0 {
			out["executionNote"] = strings.Join(rest, " ")
		}
		return
	}
	out["note"] = joined
}

func commandLimitDuration(command string) time.Duration {
	if s := CommandTimeoutSeconds(command); s != nil && *s > 0 {
		return time.Duration(*s * float64(time.Second))
	}
	return 0
}

func (tb *toolBuilder) execCommand(ctx context.Context, input map[string]any) (any, error) {
	rawCommand := inputString(input, "command")
	cwd := tb.root
	if rawCwd := inputString(input, "cwd"); rawCwd != "" {
		resolvedCwd, err := tb.resolveExecCwd(rawCwd, rawCommand)
		if err != nil {
			return nil, err
		}
		cwd = resolvedCwd
	}
	if strings.TrimSpace(rawCommand) == "" {
		return map[string]any{
			"error": MissingParamError(normalizableSchemaFromTool("exec_command", ToolSchemas()["exec_command"].Parameters), input, []string{"command"}),
		}, nil
	}
	if tb.blockDangerousCommands {
		if blocked := CheckBlockedCommand(rawCommand); blocked != "" {
			return map[string]any{"error": blocked}, nil
		}
	}
	if tb.config.BlockCommand != nil {
		if blocked := tb.config.BlockCommand(rawCommand, cwd); blocked != "" {
			return map[string]any{"error": blocked}, nil
		}
	}

	runInBg, _ := input["run_in_background"].(bool)
	defaultBudgetMS := tb.commandBudgetMS
	if defaultBudgetMS <= 0 {
		defaultBudgetMS = 290_000
	}
	if !runInBg {
		if srv := ForegroundServerCommand(ctx, rawCommand, tb.backend.ReadFile); srv != nil {
			return map[string]any{
				"error": ServerCommandRefusal(*srv, max(1, int(math.Round(float64(defaultBudgetMS)/1000)))),
			}, nil
		}
		if probe := ForegroundBrowserProbeCommand(ctx, rawCommand, tb.backend.ReadFile); probe != nil {
			return map[string]any{
				"error": BrowserProbeRefusal(*probe, max(1, int(math.Round(float64(defaultBudgetMS)/1000))), rePipeTailHead.MatchString(rawCommand)),
			}, nil
		}
	}

	var excluded []string
	if tb.config.ExcludedTestTitles != nil {
		excluded = tb.config.ExcludedTestTitles()
	}
	traced := DiagnosisTraceCommand(ctx, DiagnosisTraceArgs{
		Command:            rawCommand,
		Cwd:                cwd,
		ReadFile:           tb.backend.ReadFile,
		ReadDir:            tb.backend.ReadDir,
		ApprovedExclusions: excluded,
	})
	scopedCmd, scopedNote := RequestScopedCommand(traced.Command, excluded, ShellQuote)
	command := scopedCmd

	sleepPeek := LeadingSleepPeek(command)
	var peekedTask *bgTaskStateResult
	if sleepPeek != nil {
		peekedTask = backgroundTaskState(ctx, tb.backend, command, sleepPeek.Seconds, int64(tb.waitCeilingMS))
	}
	sleepNote := ""
	if peekedTask != nil {
		sleepNote = peekedTask.note
	}
	if sleepPeek != nil && peekedTask != nil {
		command = sleepPeek.Rest
		if command == "" {
			out := map[string]any{
				"status": "task_state",
				"note":   peekedTask.note,
			}
			if strings.TrimSpace(peekedTask.slice) != "" {
				out["outputSoFar"] = tb.sanitizeOutput(peekedTask.slice)
			}
			return out, nil
		}
	}

	budgetNote := ""
	budget := suiteBudgetOutcome{values: make(map[string]string), drift: make(map[string]SuiteBudgetDrift)}
	if tb.config.SuiteBudget != nil && IsPlaywrightRunCommand(command) {
		if pin, err := tb.config.SuiteBudget(ctx, command, cwd); err == nil && pin != nil {
			budgetNote = pin.Note
			if len(pin.Flags) > 0 {
				rewritten, placed, _ := SuiteRunBudgetCommand(command, pin.Flags)
				command = rewritten
				budget.pinned = placed
			}
			if pin.Config != "" {
				rewritten, placed := SuiteRunConfigCommand(command, pin.Config)
				if placed {
					command = rewritten
					budget.config = pin.Config
				}
			}
			if pin.Values != nil {
				budget.values = pin.Values
			}
			if pin.Drift != nil {
				budget.drift = pin.Drift
			}
		}
	}

	ceilingSeconds := 0
	declaredSeconds := 0
	if tb.commandBudgetMS > 0 {
		ceilingSeconds = max(1, int(math.Round(float64(tb.commandBudgetMS)/1000)))
		var timeoutParam float64
		if tf := inputFloatPtr(input, "timeout"); tf != nil {
			timeoutParam = *tf
		}
		declaredSeconds = DeclaredBudgetSeconds(command, timeoutParam)
	}
	overCeiling := tb.commandBudgetMS > 0 &&
		((OutputIsWithheldUntilExit(command) && (declaredSeconds > ceilingSeconds || IsPlaywrightRunCommand(command))) ||
			(IsPlaywrightRunCommand(command) && OutputRedirectTarget(command) != ""))

	if runInBg || overCeiling {
		id := newBGTaskID()
		logPath := fmt.Sprintf("/tmp/%s.log", id)
		exitFile := fmt.Sprintf("/tmp/%s.exit", id)
		scriptPath := fmt.Sprintf("/tmp/%s.sh", id)

		var wholeRunMS *int
		var liftedSeconds *float64
		if overCeiling && !runInBg {
			rewritten, secs := WithoutSuiteTimeout(command)
			if secs != nil {
				command = rewritten
				liftedSeconds = secs
			}
		} else if runInBg && IsSuiteRunCommand(command) {
			rewritten, secs := WithoutSuiteTimeout(command)
			if secs != nil && *secs > 0 {
				var measured *int
				if tb.config.SuiteRunMS != nil {
					if m, err := tb.config.SuiteRunMS(ctx, command, cwd); err == nil {
						measured = m
					}
				}
				fitsCeiling := ceilingSeconds > 0 && *secs <= float64(ceilingSeconds+ceilingFittedSlackSeconds)
				shorterThanWalk := measured != nil && *measured > 0 && *secs*1000 < float64(*measured)
				if fitsCeiling || shorterThanWalk {
					command = rewritten
					liftedSeconds = secs
					if shorterThanWalk {
						wholeRunMS = measured
					}
				}
			}
		}

		streaming := StreamingBackgroundCommand(command, &DiagnosisRunContext{
			ApprovedExclusions: excluded,
			PlatformProof:      IsPlatformProofLaunch(ctx),
		}, PlaywrightReportPathFor(id))
		if streaming.Error != "" {
			return map[string]any{"error": streaming.Error}, nil
		}
		if EndsInBackground(streaming.Command) {
			streaming.Command += "\nwait \"$!\""
		}
		var changes []string
		if liftedSeconds != nil {
			secsStr := strconv.FormatFloat(*liftedSeconds, 'f', -1, 64)
			if wholeRunMS != nil {
				changes = append(changes, fmt.Sprintf(
					"Dropped your `timeout %s` from the suite run: a whole walk takes ~%s and runs in the background, where it is bounded by `wait_for_task` and the turn’s deadline — the bound would only have killed the walk.",
					secsStr, durationText(int64(*wholeRunMS)),
				))
			} else {
				changes = append(changes, fmt.Sprintf(
					"Dropped your `timeout %s` from the suite run: in the background it is bounded by `wait_for_task` and the turn’s deadline, not by this tool’s ceiling, so the bound you wrote would only have killed the walk.",
					secsStr,
				))
			}
		}
		if scopedNote != "" {
			changes = append(changes, scopedNote)
		}
		if traced.Change != "" {
			changes = append(changes, traced.Change)
		}
		changes = append(changes, streaming.Changes...)

		prioritizedLaunch, prioritizedNote := SuiteRunPriorityLaunch(
			streaming.Command,
			fmt.Sprintf("%s %s > %s 2>&1; echo $? > %s", BackgroundScriptShell, scriptPath, logPath, exitFile),
		)
		ownTarget := OutputRedirectTarget(streaming.Command)
		ownFile := ""
		if ownTarget != "" {
			if strings.HasPrefix(ownTarget, "/") {
				ownFile = posixpath.Clean(ownTarget)
			} else {
				ownFile = posixpath.Clean(cwd + "/" + ownTarget)
			}
		}

		bgTasks.mu.Lock()
		if streaming.ReportPath != "" {
			bgTasks.reportByTask[id] = streaming.ReportPath
		}
		if ownFile != "" {
			bgTasks.outputFileByTask[id] = ownFile
		}
		bgTasks.runByTask[id] = &bgTaskRunRecord{command: streaming.Command, cwd: cwd, hasCwd: true}
		bgTasks.runOrder = append(bgTasks.runOrder, id)
		if key, ok := backendMapKey(tb.backend); ok {
			set := bgTasks.launchedByBackend[key]
			if set == nil {
				set = make(map[string]bool)
				bgTasks.launchedByBackend[key] = set
			}
			set[id] = true
		}
		bgTasks.mu.Unlock()

		scriptBody := streaming.Command + "\n"
		if err := tb.backend.WriteFile(ctx, scriptPath, scriptBody); err != nil {
			return map[string]any{"error": fmt.Sprintf("Could not start the background command: %s", err.Error())}, nil
		}
		if err := tb.backend.WriteFile(ctx, TaskStopFile(id), TaskStopScript(id)); err != nil {
			return map[string]any{"error": fmt.Sprintf("Could not start the background command: %s", err.Error())}, nil
		}
		if tb.config.PrepareBackgroundScript != nil {
			if err := tb.config.PrepareBackgroundScript(ctx, scriptPath, scriptBody); err != nil {
				return map[string]any{"error": fmt.Sprintf("Could not start the background command: %s", err.Error())}, nil
			}
		}
		launchedAt := time.Now()
		_, err := tb.backend.Run(ctx, fmt.Sprintf("nohup sh -c %s > /dev/null 2>&1 & echo $! > /tmp/%s.pid", ShellQuote(prioritizedLaunch), id), &ExecOptions{Cwd: cwd, Timeout: 15_000})
		if err != nil {
			return map[string]any{"error": fmt.Sprintf("Could not start the background command: %s", err.Error())}, nil
		}

		if overCeiling && !runInBg {
			graceUntil := time.Now().Add(time.Duration(tb.overCeilingGraceMS) * time.Millisecond)
			for time.Now().Before(graceUntil) {
				var code *int
				if rawExit, rErr := tb.backend.ReadFile(ctx, exitFile); rErr == nil {
					code = exitCodeIn(rawExit)
				}
				if code != nil {
					output, _ := tb.backend.ReadFile(ctx, logPath)
					stdout := tb.sanitizeOutput(TruncateMiddle(output, MaxOutputSize))
					rawCopy := output
					placement := SuiteRunPipelinePlacementOf(streaming.Command)
					cut := CommandCutRun(RunObservation{
						Stdout:         stdout,
						Stderr:         "",
						RawOutput:      &rawCopy,
						ExitCode:       code,
						Elapsed:        time.Since(launchedAt),
						ToolBudget:     0,
						CommandLimit:   commandLimitDuration(command),
						RunsTests:      IsSuiteRunCommand(command),
						FilteredOutput: placement.Piped,
						Sanitize:       tb.sanitizeOutput,
					})
					var graceReport *PlaywrightRunReport
					if streaming.ReportPath != "" {
						rep := ReadPlaywrightRunReport(ctx, tb.backend, streaming.ReportPath, tb.sanitizeOutput)
						graceReport = &rep
					}
					causeLog := logPath
					if ownFile != "" {
						causeLog = ownFile
					}
					causes := tb.finishedFailureCauses(ctx, output, &FailureRunContext{
						Command: streaming.Command,
						Cwd:     cwd,
						Log:     causeLog,
					})
					if cut != nil {
						advice := ""
						if !cut.Background {
							if IsSuiteRunCommand(command) {
								advice = " " + SuiteOverBudgetAdvice
							} else {
								advice = " " + SplitWorkAdvice
							}
						}
						errText := ""
						if sleepNote != "" {
							errText += sleepNote + " "
						}
						if budgetNote != "" {
							errText += budgetNote + " "
						}
						errText += CutRunSentence(*cut) + advice
						res := map[string]any{
							"stdout":   stdout,
							"stderr":   "",
							"status":   CutAtBudget,
							"exitCode": cut.ExitCode,
							"cutRun":   cut,
							"error":    errText,
						}
						if len(output) > MaxOutputSize {
							res["truncated"] = true
							res["fullOutput"] = logPath
						}
						if graceReport != nil {
							res["runReport"] = graceReport
						}
						if causes != "" {
							res["note"] = causes
						}
						return res, nil
					}
					reported := SuiteRunExitCode(code, output, placement.Piped)
					exitNote := suiteExitCodeNote(placement, reported)
					pipeNote := ""
					if reported != nil {
						pipeNote = PipelineExitCodeNote(streaming.Command, *reported, output)
					}
					notes := make([]string, 0, len(changes)+4)
					if sleepNote != "" {
						notes = append(notes, sleepNote)
					}
					if budgetNote != "" {
						notes = append(notes, budgetNote)
					}
					notes = append(notes, changes...)
					if exitNote != "" {
						notes = append(notes, exitNote)
					}
					if causes != "" {
						notes = append(notes, causes)
					}
					res := map[string]any{
						"stdout":   stdout,
						"stderr":   "",
						"exitCode": reported,
					}
					if pipeNote != "" {
						res["exitCodeNote"] = pipeNote
					}
					if len(output) > MaxOutputSize {
						res["truncated"] = true
						res["fullOutput"] = logPath
					}
					applyFinishedNotes(res, notes, causes)
					if bf := suiteBudgetField(budget); bf != nil {
						res["suiteBudget"] = bf
					}
					if graceReport != nil {
						res["runReport"] = graceReport
					}
					return res, nil
				}
				if !sleepWithContext(ctx, 1500*time.Millisecond) {
					break
				}
			}
		}

		var note strings.Builder
		if sleepNote != "" {
			note.WriteString(sleepNote + " ")
		}
		if budgetNote != "" {
			note.WriteString(budgetNote + " ")
		}
		if overCeiling {
			if declaredSeconds > ceilingSeconds {
				note.WriteString(fmt.Sprintf("This command asks for %ds, more than this tool's %ds, and its output only appears when it ends — so it was started in the background instead. ", declaredSeconds, ceilingSeconds))
			} else {
				note.WriteString(fmt.Sprintf("A Playwright run can take longer than this tool's %ds, and behind a pipe its output only appears when it ends — so it was started in the background instead. ", ceilingSeconds))
			}
		}
		note.WriteString(fmt.Sprintf(
			"Started in the background. Its output is written to %s and comes back as the stdout of wait_for_task when the command finishes (read_file cannot reach /tmp). If you have other work, do it and check back. If you need this result before you can continue, call wait_for_task with this taskId: it returns the moment the command ends, returns early when a failure cause repeats, and reports progress and the failures so far — never sleep and read the log by hand.",
			logPath,
		))
		if len(changes) > 0 {
			note.WriteString(" " + strings.Join(changes, " "))
		}
		if prioritizedNote != "" {
			note.WriteString(" " + prioritizedNote)
		}
		if ownFile != "" {
			note.WriteString(fmt.Sprintf(" This command writes its own output to %s, so the task log stays empty: wait_for_task reads that file when the command ends and reports its progress while it runs — never sleep and tail it by hand.", ownFile))
		}
		res := map[string]any{
			"taskId":   id,
			"log":      logPath,
			"exitFile": exitFile,
			"note":     note.String(),
		}
		if peekedTask != nil && strings.TrimSpace(peekedTask.slice) != "" {
			res["outputSoFar"] = tb.sanitizeOutput(peekedTask.slice)
		}
		if bf := suiteBudgetField(budget); bf != nil {
			res["suiteBudget"] = bf
		}
		return res, nil
	}

	inlineScript := InlineLocalScriptCommand(command)
	toolCeilingMS := tb.commandBudgetMS
	if inlineScript != "" {
		if toolCeilingMS <= 0 || InlineScriptBudgetMS < toolCeilingMS {
			toolCeilingMS = InlineScriptBudgetMS
		}
	}
	budgetSeconds := 0
	if toolCeilingMS > 0 {
		budgetSeconds = max(1, int(math.Round(float64(toolCeilingMS)/1000)))
	}
	var requestedMS float64
	hasRequested := false
	if tf := inputFloatPtr(input, "timeout"); tf != nil && *tf > 0 {
		requestedMS = *tf
		hasRequested = true
	}
	wantsMore := inlineScript == "" && hasRequested && requestedMS > float64(toolCeilingMS)
	effectiveBudgetMS := toolCeilingMS
	if hasRequested && toolCeilingMS > 0 {
		if int(requestedMS) < toolCeilingMS {
			effectiveBudgetMS = int(requestedMS)
		}
	}

	startedAt := time.Now()
	reportedCmd, reportPath := WithPlaywrightRunReport(command, newPWReportID())
	opts := &ExecOptions{Cwd: cwd, Timeout: tb.execTimeoutMS}
	if effectiveBudgetMS > 0 {
		opts.BudgetMS = effectiveBudgetMS
	}
	result, err := tb.backend.Run(ctx, reportedCmd, opts)
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("Command failed: %s", err.Error())}, nil
	}
	elapsed := time.Since(startedAt)

	var runReport *PlaywrightRunReport
	if reportPath != "" {
		rep := ReadPlaywrightRunReport(ctx, tb.backend, reportPath, tb.sanitizeOutput)
		runReport = &rep
	}

	ceilingNote := ""
	if wantsMore && budgetSeconds > 0 && effectiveBudgetMS > 0 && float64(elapsed.Milliseconds()) >= float64(effectiveBudgetMS)*ceilingNoteMinUsed {
		ceilingNote = fmt.Sprintf(
			"You asked for %ds; this tool's ceiling is %ds. Split the work into smaller commands (one test file, one build step) rather than re-running the same long one.",
			int(math.Round(requestedMS/1000)), budgetSeconds,
		)
	}

	grade := tb.sanitizeOutput
	if IsReadOnlyInspection(command) {
		grade = func(s string) string { return tb.sanitizeFileContent(s, "printed.ts") }
	}
	stdout := grade(TruncateMiddle(result.Stdout, MaxOutputSize))
	stderr := tb.sanitizeOutput(TruncateMiddle(result.Stderr, MaxOutputSize))
	rawCombined := result.Stdout + "\n" + result.Stderr
	causes := ""
	if IsSuiteRunCommand(command) {
		causes = tb.finishedFailureCauses(ctx, rawCombined, &FailureRunContext{Command: command, Cwd: cwd})
	}
	stdoutTruncated := len(result.Stdout) > MaxOutputSize

	exitCodeVal := result.ExitCode
	placement := SuiteRunPipelinePlacementOf(command)
	cut := CommandCutRun(RunObservation{
		Stdout:         stdout,
		Stderr:         stderr,
		RawOutput:      &rawCombined,
		ExitCode:       &exitCodeVal,
		Elapsed:        elapsed,
		ToolBudget:     time.Duration(budgetSeconds) * time.Second,
		CommandLimit:   commandLimitDuration(command),
		RunsTests:      IsSuiteRunCommand(command),
		FilteredOutput: placement.Piped,
		InlineScript:   inlineScript,
		Sanitize:       tb.sanitizeOutput,
	})
	if cut != nil {
		var cutBrowserProbe *ForegroundBrowserProbe
		if inlineScript == "" && !StartsServerProgram(command) && !IsSuiteRunCommand(command) {
			cutBrowserProbe = ForegroundBrowserProbeCommand(ctx, command, tb.backend.ReadFile)
		}
		if cutBrowserProbe != nil {
			v := cutBrowserProbe.Variable
			cut.BrowserProbe = &v
		}
		cutLead := CutRunSentence(*cut)
		var errBuf strings.Builder
		if sleepNote != "" {
			errBuf.WriteString(sleepNote + " ")
		}
		if budgetNote != "" {
			errBuf.WriteString(budgetNote + " ")
		}
		errBuf.WriteString(cutLead + " ")
		if cut.StoppedBy == ToolBudget {
			errBuf.WriteString("The output above is everything it printed until then")
			if rePipeTailHead.MatchString(command) {
				errBuf.WriteString(" — and a pipe through tail/head holds everything back until the command ends, so it printed nothing: run it without the pipe (use a line reporter and let the output stream)")
			}
			errBuf.WriteString(". ")
		}
		if inlineScript != "" {
			errBuf.WriteString(InlineScriptRunawaySentence(inlineScript, int(math.Round(cut.Seconds))))
		} else if StartsServerProgram(command) {
			errBuf.WriteString(ServerOverBudgetAdvice)
		} else if cutBrowserProbe != nil {
			errBuf.WriteString(BrowserProbeOverBudgetAdvice(*cutBrowserProbe))
		} else if IsSuiteRunCommand(command) {
			errBuf.WriteString(SuiteOverBudgetAdvice)
		} else {
			errBuf.WriteString(SplitWorkAdvice)
		}
		res := map[string]any{
			"stdout":   stdout,
			"stderr":   stderr,
			"status":   CutAtBudget,
			"exitCode": cut.ExitCode,
			"cutRun":   cut,
			"error":    errBuf.String(),
		}
		if runReport != nil {
			res["runReport"] = runReport
		}
		if stdoutTruncated {
			res["stdoutTruncated"] = true
		}
		if causes != "" {
			res["note"] = causes
		}
		return res, nil
	}

	exitCodeNote := PipelineExitCodeNote(command, result.ExitCode, rawCombined)
	res := map[string]any{
		"stdout":   stdout,
		"stderr":   stderr,
		"exitCode": result.ExitCode,
	}
	if exitCodeNote != "" {
		res["exitCodeNote"] = exitCodeNote
	}
	if peekedTask != nil && strings.TrimSpace(peekedTask.slice) != "" {
		res["outputSoFar"] = tb.sanitizeOutput(peekedTask.slice)
	}
	if bf := suiteBudgetField(budget); bf != nil {
		res["suiteBudget"] = bf
	}
	applyFinishedNotes(res, []string{sleepNote, ceilingNote, traced.Change, scopedNote, budgetNote, causes}, causes)
	if runReport != nil {
		res["runReport"] = runReport
	}
	if stdoutTruncated {
		res["stdoutTruncated"] = true
	}
	return res, nil
}

func (tb *toolBuilder) waitForTask(ctx context.Context, input map[string]any) (any, error) {
	taskID := strings.TrimSpace(inputString(input, "taskId"))
	recoveredCommand := ""

	if reTaskID.MatchString(taskID) {
		owned := ownedTaskIDs(ctx, tb.backend, []string{taskID})
		if owned != nil && !owned[taskID] {
			recent := recentTaskIDs(64)
			mine := ownedTaskIDs(ctx, tb.backend, recent)
			var list []string
			for i := len(recent) - 1; i >= 0; i-- {
				if mine != nil && mine[recent[i]] {
					list = append(list, "`"+recent[i]+"`")
				}
			}
			tail := "this project has launched no background task."
			if len(list) > 0 {
				tail = "the ids this project launched are: " + strings.Join(list, ", ") + "."
			}
			return map[string]any{
				"taskId": taskID,
				"status": "unknown",
				"note":   fmt.Sprintf("No background task `%s` was started in this project — %s", taskID, tail),
			}, nil
		}
	}

	if reTaskID.MatchString(taskID) {
		bgTasks.mu.Lock()
		needsProbe := bgTasks.outputFileByTask[taskID] == "" && !bgTasks.outputFileProbed[taskID]
		if needsProbe {
			bgTasks.outputFileProbed[taskID] = true
		}
		bgTasks.mu.Unlock()
		if needsProbe {
			if script, err := tb.backend.ReadFile(ctx, fmt.Sprintf("/tmp/%s.sh", taskID)); err == nil {
				recoveredCommand = script
				target := OutputRedirectTarget(script)
				expectedReport := PlaywrightReportPathFor(taskID)
				bgTasks.mu.Lock()
				if target != "" {
					if strings.HasPrefix(target, "/") {
						bgTasks.outputFileByTask[taskID] = posixpath.Clean(target)
					} else {
						bgTasks.outputFileByTask[taskID] = posixpath.Clean(tb.root + "/" + target)
					}
				}
				if EndsInBackground(script) {
					bgTasks.detachedByTask[taskID] = true
				}
				if bgTasks.reportByTask[taskID] == "" && CommandWritesReportTo(script, expectedReport) {
					bgTasks.reportByTask[taskID] = expectedReport
				}
				bgTasks.mu.Unlock()
			}
		}
	}

	if !reTaskID.MatchString(taskID) {
		return map[string]any{
			"error": "taskId must be the id a run_in_background command returned (it looks like `mol-bg-…`).",
		}, nil
	}

	bgTasks.mu.Lock()
	waitedBefore := bgTasks.waitedByTask[taskID]
	ownLog := bgTasks.outputFileByTask[taskID]
	detachedRun := bgTasks.detachedByTask[taskID]
	taskRecord := bgTasks.runByTask[taskID]
	bgTasks.mu.Unlock()

	logPath := fmt.Sprintf("/tmp/%s.log", taskID)
	readLog := logPath
	if ownLog != "" {
		readLog = ownLog
	}
	exitFile := fmt.Sprintf("/tmp/%s.exit", taskID)
	ceiling := int64(tb.waitCeilingMS)
	budgetMS := ceiling
	if req := inputFloatPtr(input, "timeout"); req != nil && *req > 0 {
		if int64(*req) < budgetMS {
			budgetMS = int64(*req)
		}
	}
	startedAt := time.Now()

	readExit := func() *int {
		if detachedRun {
			return nil
		}
		raw, err := tb.backend.ReadFile(ctx, exitFile)
		if err != nil {
			return nil
		}
		return exitCodeIn(raw)
	}

	logBytes := func() *int {
		bgTasks.mu.Lock()
		own := bgTasks.outputFileByTask[taskID]
		bgTasks.mu.Unlock()
		ownPart := ""
		if own != "" {
			ownPart = " " + ShellQuote(own)
		}
		r, err := tb.backend.Run(ctx, fmt.Sprintf("cat /tmp/%s.log%s 2>/dev/null | wc -c", taskID, ownPart), &ExecOptions{Timeout: 5_000})
		if err != nil {
			return nil
		}
		n, err := strconv.Atoi(strings.TrimSpace(r.Stdout))
		if err != nil {
			return nil
		}
		return &n
	}

	var started *FailureRunContext
	executedCommand := recoveredCommand
	if taskRecord != nil {
		executedCommand = taskRecord.command
		if taskRecord.hasCwd {
			started = &FailureRunContext{Command: LogicalCommandText(taskRecord.command), Cwd: taskRecord.cwd}
		}
	} else if _, hasPlan := ParseCommandPlan(executedCommand); hasPlan {
		taskRecord = &bgTaskRunRecord{command: executedCommand}
		bgTasks.mu.Lock()
		bgTasks.runByTask[taskID] = taskRecord
		bgTasks.runOrder = append(bgTasks.runOrder, taskID)
		bgTasks.mu.Unlock()
	}

	diagnosticTarget := ""
	if tb.config.YieldOnFirstFailureFor != nil {
		if target := tb.config.YieldOnFirstFailureFor(taskID); target != "" {
			if u, err := url.Parse(target); err == nil && (u.Scheme == "https" || u.Scheme == "http") {
				diagnosticTarget = strings.ToLower(u.Host)
			}
		}
	}

	midRunNote := ""
	causeInterval := time.Duration(repeatingCauseLookMS()) * time.Millisecond
	endInterval := time.Duration(taskEndLookMS) * time.Millisecond
	lastCauseLookAt := startedAt.Add(-causeInterval)
	lastEndLookAt := startedAt.Add(-endInterval)
	endedWithoutCode := false
	exitCode := readExit()

	for exitCode == nil && time.Since(startedAt).Milliseconds() < budgetMS {
		remaining := budgetMS - time.Since(startedAt).Milliseconds()
		poll := min(int64(taskPollMS), remaining)
		if !sleepWithContext(ctx, time.Duration(poll)*time.Millisecond) {
			break
		}
		exitCode = readExit()
		if exitCode != nil {
			break
		}
		if time.Since(lastEndLookAt) >= endInterval {
			lastEndLookAt = time.Now()
			st := taskEndState(ctx, tb.backend, taskID)
			if st.ended {
				exitCode = st.exitCode
				endedWithoutCode = st.exitCode == nil
				break
			}
		}
		if time.Since(lastCauseLookAt) < causeInterval {
			continue
		}
		lastCauseLookAt = time.Now()
		bgTasks.mu.Lock()
		ownNow := bgTasks.outputFileByTask[taskID]
		bgTasks.mu.Unlock()
		r, err := tb.backend.Run(ctx, RunningCauseCommand(logPath, ownNow, executedCommand), &ExecOptions{Timeout: 10_000})
		if err != nil {
			continue
		}
		step := CommandStepView(executedCommand, r.Stdout)
		causeLog := step.Output
		stepIdentity := step.StepKey
		if stepIdentity == "" {
			stepIdentity = step.Command
		}
		bgTasks.mu.Lock()
		prevStep, hasPrevStep := bgTasks.diagnosticStepByTask[taskID]
		if hasPrevStep && prevStep != stepIdentity {
			delete(bgTasks.repeatingCauseNoted, taskID)
			delete(bgTasks.midRunLeadNoted, taskID)
			delete(bgTasks.inlineFailuresByTask, taskID)
			midRunNote = ""
			if taskRecord != nil {
				taskRecord.diagnosticCauses = nil
			}
		}
		bgTasks.diagnosticStepByTask[taskID] = stepIdentity
		alreadyNoted := bgTasks.repeatingCauseNoted[taskID]
		bgTasks.mu.Unlock()

		_, hasPlan := ParseCommandPlan(executedCommand)
		if step.Command != "" && ((taskRecord != nil && taskRecord.hasCwd) || hasPlan) {
			c := tb.root
			if taskRecord != nil && taskRecord.hasCwd {
				c = taskRecord.cwd
			}
			started = &FailureRunContext{Command: step.Command, Cwd: c}
		} else {
			started = nil
		}
		if (hasPlan && step.Command == "") || alreadyNoted {
			continue
		}

		runTarget := SuiteCommandTarget(step.Command)
		localDiagnostic := budgetMS > 30_000 && runTarget == "local" && NamesNoRetries(step.Command)
		yieldDiagnostic := IsSuiteRunCommand(step.Command) &&
			(localDiagnostic || (diagnosticTarget != "" && runTarget != "local" && runTarget == diagnosticTarget))
		if yieldDiagnostic && taskRecord == nil {
			taskRecord = &bgTaskRunRecord{command: executedCommand}
			bgTasks.mu.Lock()
			bgTasks.runByTask[taskID] = taskRecord
			bgTasks.runOrder = append(bgTasks.runOrder, taskID)
			bgTasks.mu.Unlock()
		}

		bgTasks.mu.Lock()
		hasInline := bgTasks.inlineFailuresByTask[taskID]
		bgTasks.mu.Unlock()
		if !hasInline && LogShowsInlineFailureBodies(causeLog, nil, nil) {
			bgTasks.mu.Lock()
			bgTasks.inlineFailuresByTask[taskID] = true
			bgTasks.mu.Unlock()
		}
		found := FindRepeatingFailure(causeLog)
		var universal *UniversalCause
		if step.Complete {
			universal = DetectUniversalCause(causeLog, found, step.Command)
		}
		stopCause := EarlyReturnCause(found, universal)
		if stopCause != nil {
			noted := RepeatingFailure{Count: stopCause.Count, Tests: stopCause.Tests}
			if found != nil {
				noted = *found
			}
			earlyMS := time.Since(startedAt).Milliseconds()
			bgTasks.mu.Lock()
			bgTasks.repeatingCauseNoted[taskID] = true
			bgTasks.waitedByTask[taskID] = waitedBefore + earlyMS
			bgTasks.mu.Unlock()
			return map[string]any{
				"taskId":   taskID,
				"status":   "repeating_failure",
				"waitedMs": earlyMS,
				"note": RepeatingFailureNote(noted, RepeatingFailureNoteOptions{
					TaskID:    taskID,
					Log:       readLog,
					Stop:      TaskStopCommand(ctx, tb.backend, taskID),
					Universal: stopCause,
					Run:       started,
				}),
			}, nil
		}

		var finalCauses []string
		if yieldDiagnostic {
			var excluded []string
			if tb.config.ExcludedTestTitles != nil {
				excluded = tb.config.ExcludedTestTitles()
			}
			LogShowsInlineFailureBodies(causeLog, excluded, &InlineFailureBodyOptions{
				FinalOnly:         true,
				NoRetries:         NamesNoRetries(step.Command),
				ExcludeTestBudget: !localDiagnostic,
				OnCause: func(cause string) {
					finalCauses = append(finalCauses, cause)
				},
			})
		}
		hasFresh := false
		if taskRecord != nil && len(finalCauses) > 0 {
			bgTasks.mu.Lock()
			for _, c := range finalCauses {
				if taskRecord.diagnosticCauses == nil || !taskRecord.diagnosticCauses[c] {
					hasFresh = true
					break
				}
			}
			bgTasks.mu.Unlock()
		}
		if hasFresh {
			exitCode = readExit()
			if exitCode != nil {
				break
			}
			var fresh []string
			bgTasks.mu.Lock()
			if taskRecord.diagnosticCauses == nil {
				taskRecord.diagnosticCauses = make(map[string]bool)
			}
			for _, c := range finalCauses {
				if !taskRecord.diagnosticCauses[c] {
					taskRecord.diagnosticCauses[c] = true
					fresh = append(fresh, c)
				}
			}
			earlyMS := time.Since(startedAt).Milliseconds()
			if len(fresh) > 0 {
				bgTasks.waitedByTask[taskID] = waitedBefore + earlyMS
			}
			bgTasks.mu.Unlock()
			if len(fresh) == 0 {
				continue
			}
			sanitizedFresh := make([]string, len(fresh))
			for i, c := range fresh {
				sanitizedFresh[i] = tb.sanitizeOutput(c)
			}
			var note string
			if localDiagnostic {
				note = fmt.Sprintf(
					"A test in this local diagnostic has failed on its final attempt. This is partial output, not a completed result; the task is still running against mutable local source. While it runs, editing app/src or api/src now changes the code the run is testing, and its result no longer counts. Read the failure and plan its fix now. Before editing app source, either collect the completed run with `wait_for_task`, or stop this diagnostic and collect its stopped result: `exec_command: %s`. A stopped diagnostic is not a passing suite proof. Do not start another test run against this app until this task ends.",
					TaskStopCommand(ctx, tb.backend, taskID),
				)
				if found != nil {
					note += "\n" + RepeatingFailureNote(*found, RepeatingFailureNoteOptions{
						TaskID:             taskID,
						Log:                readLog,
						Stop:               "",
						Universal:          nil,
						Run:                started,
						EditsInvalidateRun: true,
					})
				}
			} else {
				note = "A test in this run has failed on its final attempt, so this deployed run will not pass. This is partial log output, not a completed result: leave the task running while you fix and collect any new causes it exposes. Local edits do not change this deployed build, so start on this failure now: read the failing spec and the code it drives, and fix it while the run keeps walking. Once every known cause is fixed, deploy now. When a newer deployment of this project lands, the platform stops its own superseded proof, keeps its results as diagnosis, and starts the new proof. Collect the platform-started task with `wait_for_task`; do not stop it or start its replacement by hand. A user-started run or a run against another host is left running; collect that run before starting another browser walk. Do not start a second test run while this task is running. Its remaining tests stay unmeasured; hand-back still requires the full supplied suite against the new deployed build to pass with its own settings."
			}
			return map[string]any{
				"taskId":           taskID,
				"status":           "running",
				"waitedMs":         earlyMS,
				"outputSoFar":      tb.sanitizeOutput(TruncateMiddle(causeLog, MaxOutputSize)),
				"newFailureCauses": sanitizedFresh,
				"note":             note,
			}, nil
		}

		if found == nil {
			continue
		}
		bgTasks.mu.Lock()
		leadAlready := bgTasks.midRunLeadNoted[taskID]
		if !leadAlready || midRunNote != "" {
			bgTasks.midRunLeadNoted[taskID] = true
			bgTasks.mu.Unlock()
			editsInvalidate := started == nil || SuiteCommandTarget(started.Command) == "local"
			midRunNote = RepeatingFailureNote(*found, RepeatingFailureNoteOptions{
				TaskID:             taskID,
				Log:                readLog,
				Stop:               "",
				Universal:          nil,
				Run:                started,
				EditsInvalidateRun: editsInvalidate,
			})
		} else {
			bgTasks.mu.Unlock()
		}
	}

	waitedMS := time.Since(startedAt).Milliseconds()
	bgTasks.mu.Lock()
	bgTasks.waitedByTask[taskID] = waitedBefore + waitedMS
	bgTasks.mu.Unlock()

	if exitCode == nil && !endedWithoutCode {
		grownTo := logBytes()
		bgTasks.mu.Lock()
		lastSize, hasLastSize := bgTasks.logBytesByTask[taskID]
		if grownTo != nil {
			bgTasks.logBytesByTask[taskID] = *grownTo
		}
		ownNow := bgTasks.outputFileByTask[taskID]
		bgTasks.mu.Unlock()

		stillWriting := grownTo != nil && ((!hasLastSize && *grownTo > 0) || (hasLastSize && *grownTo > lastSize))
		soFar := ""
		sliceCmd := RunningOutputSliceCommand(logPath)
		if ownNow != "" {
			sliceCmd = RunningOutputSliceCommand(logPath, ownNow)
		}
		if r, err := tb.backend.Run(ctx, sliceCmd, &ExecOptions{Timeout: 5_000}); err == nil {
			soFar = r.Stdout
		}
		bgTasks.mu.Lock()
		hasInline := bgTasks.inlineFailuresByTask[taskID]
		if !hasInline && LogShowsInlineFailureBodies(soFar, nil, nil) {
			bgTasks.inlineFailuresByTask[taskID] = true
			hasInline = true
		}
		bgTasks.mu.Unlock()

		progress := runningNote(waitProgressClauses(waitProgressInput{
			taskID:        taskID,
			slice:         soFar,
			stillWriting:  stillWriting,
			bytes:         grownTo,
			ceilingMS:     ceiling,
			waitedMS:      waitedBefore + waitedMS,
			observationMS: min(budgetMS, waitedMS),
		}))
		midRun := ""
		if midRunNote != "" {
			midRun = " " + midRunNote
		}
		res := map[string]any{
			"taskId":   taskID,
			"status":   "running",
			"waitedMs": waitedMS,
		}
		if strings.TrimSpace(soFar) != "" {
			res["outputSoFar"] = tb.sanitizeOutput(soFar)
		}
		if stillWriting && waitedBefore+waitedMS >= stuckAfterMS() {
			bgTasks.mu.Lock()
			bgTasks.waitedByTask[taskID] = 0
			bgTasks.mu.Unlock()
			res["note"] = progress + " Call wait_for_task again to keep waiting — it returns the moment the command ends and reports the failures as they appear." + midRun
			return res, nil
		}
		var body string
		if strings.TrimSpace(soFar) != "" {
			inlineClause := "this run prints each failure's error only in the summary at the end; until then the ✘ rows are all there is. "
			if hasInline {
				inlineClause = "this run writes each failure's own report into the log as that test fails, right under its ✘ line, not only in the summary at the end. "
			}
			body = fmt.Sprintf(
				"outputSoFar is the failure lines so far (up to %d) and then the end of the log, not the whole run — `grep -n '✘' %s | head -40` lists every failure, `grep -n -A 20 '<test name>' %s` reads one failure's error: %s",
				RunningFailureLines, readLog, readLog, inlineClause,
			)
		} else {
			body = fmt.Sprintf("Nothing has been printed yet — `grep -n '✘' %s | head -40` lists failures as they appear. ", readLog)
		}
		meanwhile := "Meanwhile do work that leaves the code under test alone (read the failures so far, plan the fixes): editing app/src or api/src now changes the code the run is testing, and its result no longer counts."
		if started != nil && SuiteCommandTarget(started.Command) != "local" {
			meanwhile = "Meanwhile fix what it has already named: this run tests the deployed build, so editing app/src or api/src now does not change what it tests — fix the causes it has already named while it walks, run nothing against the app until it ends, then deploy once."
		}
		res["note"] = progress + " Call wait_for_task again to keep waiting — its result carries the log output. " + body + meanwhile + midRun
		return res, nil
	}

	output, _ := tb.backend.ReadFile(ctx, logPath)
	bgTasks.mu.Lock()
	ownFile := bgTasks.outputFileByTask[taskID]
	record := bgTasks.runByTask[taskID]
	reportPath := bgTasks.reportByTask[taskID]
	bgTasks.mu.Unlock()

	if ownFile != "" && len(strings.TrimSpace(output)) < 2000 {
		if ownText, err := tb.backend.ReadFile(ctx, ownFile); err == nil && strings.TrimSpace(ownText) != "" {
			if strings.TrimSpace(output) != "" {
				output = strings.TrimRight(output, " \t\r\n") + "\n" + ownText
			} else {
				output = ownText
			}
		}
	}

	var run *FailureRunContext
	if record != nil && record.hasCwd {
		causeLog := logPath
		if ownFile != "" {
			causeLog = ownFile
		}
		run = &FailureRunContext{Command: LogicalCommandText(record.command), Cwd: record.cwd, Log: causeLog}
	}
	var runReport *PlaywrightRunReport
	if reportPath != "" {
		rep := ReadPlaywrightRunReport(ctx, tb.backend, reportPath, tb.sanitizeOutput)
		runReport = &rep
	}
	causes := tb.finishedFailureCauses(ctx, output, run)

	if run != nil {
		if startedAtMS, ok := taskStartedAt(taskID); ok {
			rawCopy := output
			placement := SuiteRunPipelinePlacementOf(run.Command)
			cut := CommandCutRun(RunObservation{
				Stdout:         output,
				Stderr:         "",
				RawOutput:      &rawCopy,
				ExitCode:       exitCode,
				Elapsed:        time.Duration(max(int64(0), time.Now().UnixMilli()-startedAtMS)) * time.Millisecond,
				ToolBudget:     0,
				CommandLimit:   commandLimitDuration(run.Command),
				RunsTests:      IsSuiteRunCommand(run.Command),
				FilteredOutput: placement.Piped,
				Sanitize:       tb.sanitizeOutput,
			})
			if cut != nil {
				res := map[string]any{
					"taskId":   taskID,
					"status":   CutAtBudget,
					"exitCode": cut.ExitCode,
					"waitedMs": waitedMS,
					"cutRun":   cut,
					"stdout":   tb.sanitizeOutput(TruncateMiddle(output, MaxOutputSize)),
				}
				applyFinishedNotes(res, []string{CutRunSentence(*cut), causes}, causes)
				if len(output) > MaxOutputSize {
					res["truncated"] = true
					res["fullOutput"] = logPath
				}
				if runReport != nil {
					res["runReport"] = runReport
				}
				return res, nil
			}
		}
	}

	placement := SuiteRunPipelinePlacement{}
	if run != nil {
		placement = SuiteRunPipelinePlacementOf(run.Command)
	}
	reported := SuiteRunExitCode(exitCode, output, placement.Piped)
	noCodeNote := ""
	if !endedWithoutCode {
		noCodeNote = suiteExitCodeNote(placement, reported)
	}
	endedNote := ""
	if endedWithoutCode {
		ownClause := ""
		if ownFile != "" {
			ownClause = fmt.Sprintf(", and its own output (%s) is the result below", ownFile)
		}
		endedNote = "It ended without writing an exit code — its process is gone" + ownClause + ". Read that result; do not wait on this task again."
	}
	res := map[string]any{
		"taskId":   taskID,
		"status":   "completed",
		"exitCode": reported,
		"waitedMs": waitedMS,
		"stdout":   tb.sanitizeOutput(TruncateMiddle(output, MaxOutputSize)),
	}
	applyFinishedNotes(res, []string{causes, noCodeNote, endedNote}, causes)
	if len(output) > MaxOutputSize {
		res["truncated"] = true
		res["fullOutput"] = logPath
	}
	if runReport != nil {
		res["runReport"] = runReport
	}
	return res, nil
}
