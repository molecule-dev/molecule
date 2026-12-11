package aitools

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	posixpath "path"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// FeedbackSource is a source file already read by the caller (absolute path).
type FeedbackSource struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

// FeedbackSpec is one project spec with its normal locally targeted runner command.
type FeedbackSpec struct {
	FeedbackSource
	Command string `json:"command"`
	Cwd     string `json:"cwd"`
}

// FeedbackProject holds the caller's known source and spec inventory.
type FeedbackProject struct {
	Root      string           `json:"root,omitempty"`
	Sources   []FeedbackSource `json:"sources"`
	Specs     []FeedbackSpec   `json:"specs"`
	TestRoots []string         `json:"testRoots,omitempty"`
}

// PlaywrightFeedbackFailure describes one native Playwright test failure.
type PlaywrightFeedbackFailure struct {
	Spec        string   `json:"spec"`
	Line        int      `json:"line"`
	Error       string   `json:"error"`
	Locator     string   `json:"locator"`
	TestID      string   `json:"testId,omitempty"`
	Rendered    string   `json:"rendered,omitempty"`
	SourceFiles []string `json:"sourceFiles"`
}

// FeedbackTestOutcome describes one completed native test with a conservative monotonic start clock.
type FeedbackTestOutcome struct {
	ID           string  `json:"id"`
	Status       string  `json:"status"` // "passed", "failed", "skipped"
	Revision     *int    `json:"revision,omitempty"`
	StartedAfter float64 `json:"startedAfter"`
}

// PlaywrightFeedbackResult is a diagnosis of one spec file at one source revision.
type PlaywrightFeedbackResult struct {
	Spec          string                      `json:"spec"`
	Revision      int                         `json:"revision"`
	DurationMS    int64                       `json:"durationMs"`
	Status        string                      `json:"status"` // "passed", "failed", "skipped", "unavailable", "cancelled"
	Failures      []PlaywrightFeedbackFailure `json:"failures"`
	NativeStats   *PlaywrightReportStats      `json:"nativeStats,omitempty"`
	Reason        string                      `json:"reason,omitempty"`
	Tests         []FeedbackTestOutcome       `json:"tests,omitempty"`
	SelectedTests []string                    `json:"selectedTests,omitempty"`
	LastRun       string                      `json:"lastRun,omitempty"`
	PassedTests   []string                    `json:"passedTests,omitempty"`
	SerialGroups  [][]string                  `json:"serialGroups,omitempty"`
	Selection     string                      `json:"selection,omitempty"` // "", "last-failed"
}

// PlaywrightFeedbackOptions configures CreatePlaywrightFeedback.
type PlaywrightFeedbackOptions struct {
	Load func(ctx context.Context) (FeedbackProject, error)
	Run  func(
		ctx context.Context,
		spec FeedbackSpec,
		sources []string,
		revision int,
		emit func(PlaywrightFeedbackResult),
		lastRun string,
	) (PlaywrightFeedbackResult, error)
	OnResult func(PlaywrightFeedbackResult)
}

// PlaywrightFeedbackCheckOptions configures PlaywrightFeedback.Check.
type PlaywrightFeedbackCheckOptions struct {
	FailedOnly bool
}

// PlaywrightFeedback tracks source writes and runs explicit native Playwright checkpoints.
type PlaywrightFeedback interface {
	Changed(paths []string)
	Check(ctx context.Context, options *PlaywrightFeedbackCheckOptions) ([]PlaywrightFeedbackResult, error)
	FailingSpecs() []string
	Revision() int
	Record(results []PlaywrightFeedbackResult, revision int)
	Close() error
}

// SelectedFeedbackSpec pairs a spec with the triggering source paths.
type SelectedFeedbackSpec struct {
	Spec        FeedbackSpec `json:"spec"`
	SourceFiles []string     `json:"sourceFiles"`
}

// SelectFeedbackSpecs keeps the caller's test inventory order and attaches changed source paths.
func SelectFeedbackSpecs(project FeedbackProject, changed []string) []SelectedFeedbackSpec {
	out := make([]SelectedFeedbackSpec, len(project.Specs))
	for i, spec := range project.Specs {
		out[i] = SelectedFeedbackSpec{
			Spec:        spec,
			SourceFiles: slices.Clone(changed),
		}
	}
	return out
}

// WithSerialGroups expands test IDs to include every member of any serial group they belong to.
func WithSerialGroups(ids []string, groups [][]string) []string {
	seen := make(map[string]bool)
	var out []string
	for _, id := range ids {
		var found []string
		for _, members := range groups {
			if slices.Contains(members, id) {
				found = members
				break
			}
		}
		if found == nil {
			found = []string{id}
		}
		for _, member := range found {
			if !seen[member] {
				seen[member] = true
				out = append(out, member)
			}
		}
	}
	return out
}

// JoinSerialGroups merges overlapping serial groups, keeping only groups with length > 1.
func JoinSerialGroups(known [][]string, seen [][]string) [][]string {
	groups := make([][]string, len(known))
	for i, g := range known {
		groups[i] = slices.Clone(g)
	}
	for _, group := range seen {
		var kept [][]string
		joinedSet := make(map[string]bool)
		var joined []string
		for _, existing := range groups {
			overlaps := false
			for _, id := range existing {
				if slices.Contains(group, id) {
					overlaps = true
					break
				}
			}
			if overlaps {
				for _, id := range existing {
					if !joinedSet[id] {
						joinedSet[id] = true
						joined = append(joined, id)
					}
				}
			} else {
				kept = append(kept, existing)
			}
		}
		for _, id := range group {
			if !joinedSet[id] {
				joinedSet[id] = true
				joined = append(joined, id)
			}
		}
		groups = append(kept, joined)
	}
	var out [][]string
	for _, g := range groups {
		if len(g) > 1 {
			out = append(out, g)
		}
	}
	return out
}

// FeedbackReporterSource returns the CommonJS Playwright reporter used by RunPlaywrightFeedback.
func FeedbackReporterSource() string {
	return `
const fs = require('node:fs');
module.exports = class FeedbackReporter {
  began = performance.now();
  starts = new Map();
  onTestBegin(test) { this.starts.set(test.id, performance.now() - this.began); }
  onBegin(config, suite) {
    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
    this.began = performance.now();
    // The selected tests, and the tests of each outermost serial group (describe.serial or
    // describe.configure({mode:'serial'})): those depend on each other and only run together.
    const serial = [];
    const walk = (s) => { if (s._parallelMode === 'serial') { serial.push(s.allTests().map((t) => t.id)); return; } s.suites.forEach(walk); };
    walk(suite);
    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({selected: suite.allTests().map((t) => t.id), serial}) + '\n');
  }
  onTestEnd(test, result) {
    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
    const timing = this.starts.has(test.id) ? {startedAfterMs: this.starts.get(test.id)} : {};
    if (result.status !== 'skipped' && result.status === test.expectedStatus) {
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, passed: true, ...timing}) + '\n');
      return;
    }
    if (result.status === 'skipped') {
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, skipped: true, ...timing}) + '\n');
      return;
    }
    if (result.status === test.expectedStatus || !['failed','timedOut'].includes(result.status)) return;
    const errors = result.errors || [];
    const error = errors.map(e => e.message || '').join('\n');
    const location = [...errors].reverse().find(e => e.location)?.location || test.location;
    const attachment = result.attachments.find(a => a.name === 'error-context' && a.path);
    let rendered;
    if (attachment) try {
      const text = fs.readFileSync(attachment.path, 'utf8');
      const fence = String.fromCharCode(96).repeat(3);
      const yaml = text.split(fence + 'yaml\n')[1];
      if (yaml) rendered = yaml.split(fence)[0].trim().slice(0, 2000);
      else {
        const section = text.split('# Page snapshot')[1];
        if (section) rendered = section.split(fence)[1]?.split('\n').slice(1).join('\n').trim().slice(0, 2000);
      }
    } catch {}
    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS,
      JSON.stringify({id: test.id, ...timing, spec: location.file, line: location.line, error: error.slice(0, 6000), rendered}) + '\n');
  }
};`
}

// NativeTimedTest records one test outcome with its monotonic start offset since onBegin.
type NativeTimedTest struct {
	ID             string  `json:"id"`
	Status         string  `json:"status"`
	StartedAfterMS float64 `json:"startedAfterMs"`
}

// NativeTestOutcomes summarizes reporter JSONL events by outcome, selection, and serial groups.
type NativeTestOutcomes struct {
	Failed   []string          `json:"failed"`
	Passed   []string          `json:"passed"`
	Skipped  []string          `json:"skipped"`
	Selected []string          `json:"selected,omitempty"`
	Serial   [][]string        `json:"serial"`
	Tests    []NativeTimedTest `json:"tests"`
}

func isValidTestID(s string) bool {
	return len(s) > 0 && len(s) <= 200
}

// ParseNativeTestOutcomes parses FeedbackReporter JSONL lines (ignoring an incomplete trailing line).
func ParseNativeTestOutcomes(text string) NativeTestOutcomes {
	out := NativeTestOutcomes{
		Failed:  []string{},
		Passed:  []string{},
		Skipped: []string{},
		Serial:  [][]string{},
		Tests:   []NativeTimedTest{},
	}
	if len(text) > 1_000_000 {
		return out
	}
	failedSet := make(map[string]bool)
	passedSet := make(map[string]bool)
	skippedSet := make(map[string]bool)

	lines := strings.Split(text, "\n")
	if len(lines) <= 1 {
		return out
	}
	for _, line := range lines[:len(lines)-1] {
		var event map[string]any
		if json.Unmarshal([]byte(line), &event) != nil || event == nil {
			continue
		}
		if rawSelected, ok := event["selected"].([]any); ok {
			sel := make([]string, 0, min(len(rawSelected), 1000))
			for _, item := range rawSelected {
				if s, ok := item.(string); ok && isValidTestID(s) && len(sel) < 1000 {
					sel = append(sel, s)
				}
			}
			out.Selected = sel
			var serial [][]string
			if rawSerial, ok := event["serial"].([]any); ok {
				for _, rawGroup := range rawSerial {
					arr, ok := rawGroup.([]any)
					if !ok {
						continue
					}
					var group []string
					for _, item := range arr {
						if s, ok := item.(string); ok && isValidTestID(s) && len(group) < 1000 {
							group = append(group, s)
						}
					}
					if len(group) > 1 {
						serial = append(serial, group)
					}
				}
			}
			if serial == nil {
				serial = [][]string{}
			}
			out.Serial = serial
			continue
		}
		id, ok := event["id"].(string)
		if !ok || !isValidTestID(id) {
			continue
		}
		passed, _ := event["passed"].(bool)
		skipped, _ := event["skipped"].(bool)
		_, hasError := event["error"].(string)
		status := ""
		if passed {
			if !passedSet[id] {
				passedSet[id] = true
				out.Passed = append(out.Passed, id)
			}
			status = "passed"
		} else if skipped {
			if !skippedSet[id] {
				skippedSet[id] = true
				out.Skipped = append(out.Skipped, id)
			}
			status = "skipped"
		} else if hasError {
			if !failedSet[id] {
				failedSet[id] = true
				out.Failed = append(out.Failed, id)
			}
			status = "failed"
		}
		if startedAfter, ok := event["startedAfterMs"].(float64); ok && !math.IsNaN(startedAfter) && !math.IsInf(startedAfter, 0) && startedAfter >= 0 && status != "" {
			out.Tests = append(out.Tests, NativeTimedTest{
				ID:             id,
				Status:         status,
				StartedAfterMS: startedAfter,
			})
		}
	}
	return out
}

var (
	fbStripVTRE      = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]`)
	fbLocatorWaitRE  = regexp.MustCompile(`(?:Locator:\s*|waiting for )(locator\([^\n]+|getBy[^\n]+)`)
	fbStrictModeRE   = regexp.MustCompile(`strict mode violation: ([^\n]+)`)
	fbExpectAssertRE = regexp.MustCompile(`(?:^|\n)((?:Error: )?expect\([^\n]+|AssertionError:[^\n]+)`)
	fbTimeoutOpRE    = regexp.MustCompile(`(?:^|\n)TimeoutError: ((?:page|locator)\.[\w.]+): Timeout \d+ms exceeded\.`)
	fbTestTimeoutRE  = regexp.MustCompile(`Test timeout of \d+ms exceeded\.`)
	fbErrorOpRE      = regexp.MustCompile(`(?:^|\n)Error: ((?:page|locator)\.[\w.]+):`)
	fbSourceExtRE    = regexp.MustCompile(`(?i)\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|json|mdx?)$`)
	fbNpmNoticeRE    = regexp.MustCompile(`(?i)^npm (?:warn|notice)\b`)
)

// NativeFeedbackFailures parses completed failure events from FeedbackReporter JSONL.
func NativeFeedbackFailures(text string, sourceFiles []string) []PlaywrightFeedbackFailure {
	out := []PlaywrightFeedbackFailure{}
	if len(text) > 1_000_000 {
		return out
	}
	lines := strings.Split(text, "\n")
	if len(lines) <= 1 {
		return out
	}
	for _, line := range lines[:len(lines)-1] {
		var event struct {
			Spec     *string  `json:"spec"`
			ID       *string  `json:"id"`
			Line     *float64 `json:"line"`
			Error    *string  `json:"error"`
			Rendered *string  `json:"rendered"`
		}
		if json.Unmarshal([]byte(line), &event) != nil {
			continue
		}
		if event.Spec == nil || event.Line == nil || event.Error == nil {
			continue
		}
		clean := fbStripVTRE.ReplaceAllString(*event.Error, "")
		if len(clean) > 6000 {
			clean = trimUTF8(clean, 6000)
		}
		errMsg := RedactSecrets(clean)
		locator := ""
		if m := fbLocatorWaitRE.FindStringSubmatch(errMsg); m != nil {
			locator = m[1]
		} else if m := fbStrictModeRE.FindStringSubmatch(errMsg); m != nil {
			locator = m[1]
		} else if m := fbExpectAssertRE.FindStringSubmatch(errMsg); m != nil {
			locator = m[1]
		} else if m := fbTimeoutOpRE.FindStringSubmatch(errMsg); m != nil {
			locator = m[1]
		} else if fbTestTimeoutRE.MatchString(errMsg) {
			if m := fbErrorOpRE.FindStringSubmatch(errMsg); m != nil {
				locator = m[1]
			}
		}
		if locator == "" {
			for _, l := range strings.Split(errMsg, "\n") {
				if strings.TrimSpace(l) != "" {
					locator = l
					break
				}
			}
		}
		if locator == "" {
			continue
		}
		item := PlaywrightFeedbackFailure{
			Spec:        *event.Spec,
			Line:        int(*event.Line),
			Error:       errMsg,
			Locator:     locator,
			SourceFiles: slices.Clone(sourceFiles),
		}
		if event.ID != nil && isValidTestID(*event.ID) {
			item.TestID = *event.ID
		}
		if event.Rendered != nil && *event.Rendered != "" {
			r := *event.Rendered
			if len(r) > 2000 {
				r = trimUTF8(r, 2000)
			}
			item.Rendered = RedactSecrets(r)
		}
		out = append(out, item)
	}
	return out
}

// FeedbackProcessOptions configures FeedbackProcessSource.
type FeedbackProcessOptions struct {
	Command    string `json:"command"`
	Cwd        string `json:"cwd"`
	Root       string `json:"root"`
	Directory  string `json:"directory"`
	Foreground bool   `json:"foreground,omitempty"`
}

const feedbackProcessFnSource = `function feedbackProcess(loadModule, config) {
  const fs = loadModule('node:fs');
  const cp = loadModule('node:child_process');
  const os = loadModule('node:os');
  const path = loadModule('node:path');
  const stopFile = path.join(config.directory, 'stop');
  const yielded = path.join(config.directory, 'yielded');
  const reasonPath = path.join(config.directory, 'yield-reason.json');
  let reason;
  const preemptedBy = (pid, kind) => { reason = { pid: Number(pid), kind }; return true; };
  const recordYield = () => { fs.writeFileSync(yielded, 'foreground'); if (reason) fs.writeFileSync(reasonPath, JSON.stringify(reason)); };
  if (!config.foreground) try { os.setPriority(0, 19); } catch (_) {}
  let child = undefined;
  let done = false;
  const owned = new Map();
  const rememberChildren = () => {
    if (!child?.pid || process.platform !== 'linux') return;
    const processes = new Map();
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        processes.set(Number(pid), { parent: Number(fields[1]), ticks: fields[19] });
      } catch (_) {}
    }
    for (const [pid, entry] of processes) {
      const seen = new Set();
      let ancestor = pid;
      while (ancestor > 1 && !seen.has(ancestor)) {
        const ticks = owned.get(ancestor);
        if (ancestor === child.pid || (ticks !== undefined && ticks === processes.get(ancestor)?.ticks)) {
          owned.set(pid, entry.ticks);
          break;
        }
        seen.add(ancestor);
        ancestor = processes.get(ancestor)?.parent ?? 0;
      }
    }
  };
  const stop = (fg = false) => {
    if (done) return;
    done = true;
    if (fg) recordYield();
    rememberChildren();
    for (const [pid, ticks] of [...owned].reverse()) {
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === ticks) process.kill(pid, 'SIGKILL');
      } catch (_) {}
    }
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {} }
  };
  const ancestors = new Set();
  let parent = process.pid;
  while (parent > 1 && !ancestors.has(parent)) {
    ancestors.add(parent);
    try {
      const stat = fs.readFileSync('/proc/' + parent + '/stat', 'utf8');
      parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch (_) { break; }
  }
  const foreground = () => {
    if (config.foreground) return false;
    if (process.platform !== 'linux') return false;
    const project = fs.statSync(config.root);
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || ancestors.has(Number(pid))) continue;
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z' || Number(fields[2]) === child?.pid || owned.get(Number(pid)) === fields[19]) continue;
        const cwd = fs.readlinkSync('/proc/' + pid + '/cwd');
        if (cwd !== config.root && !cwd.startsWith(config.root + path.sep)) continue;
        const other = fs.statSync('/proc/' + pid + '/root' + config.root);
        if (other.dev !== project.dev || other.ino !== project.ino) continue;
        let environ = '';
        try { environ = fs.readFileSync('/proc/' + pid + '/environ', 'utf8'); } catch (_) {}
        if (environ.split('\0').some((entry) => entry.startsWith('MOL_TEST_FEEDBACK_EVENTS='))) continue;
        const argv = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean);
        const executable = path.basename(argv[0] || '');
        if (/^(?:npm|npx|pnpm|yarn|bun)(?: run)? (?:test(?::[\w-]+)?|build|deploy|install|ci|i|add)(?: |$)/.test(executable)) return preemptedBy(pid, 'package script');
        const native = argv.slice(0, 3).some((a) => /(?:^|\/)(?:@playwright\/test|playwright(?:-core)?)(?:\/|$)/.test(a));
        if (native || /^(?:playwright|fly|flyctl|vercel|netlify)$/.test(executable)) return preemptedBy(pid, native || executable === 'playwright' ? 'browser work' : 'deployment');
        if (argv.slice(1, 4).some((a) => a === 'deploy' || a === 'build')) return preemptedBy(pid, 'build/deploy');
        if (/^(?:npm|npx|pnpm|yarn|bun|corepack)(?:\.c?js)?$/.test(executable) || argv.some((a) => /\/(?:npm|npx)-cli\.js$/.test(a))) {
          if (argv.some((a) => /^(?:test(?::[\w-]+)?|e2e|build|deploy|install|ci|i|add)$/.test(a))) return preemptedBy(pid, 'test/build/deploy/install');
        }
      } catch (_) {}
    }
    return false;
  };
  if (fs.existsSync(stopFile) || foreground()) { recordYield(); process.exitCode = 125; return; }
  const lowPriority = 'if command -v ionice >/dev/null 2>&1; then ionice -c 3 -p $$ 2>/dev/null; fi; if command -v chrt >/dev/null 2>&1; then chrt --idle --pid 0 $$ 2>/dev/null; fi; if [ -w /proc/$$/oom_score_adj ]; then { echo 1000 > /proc/$$/oom_score_adj; } 2>/dev/null; fi; exec sh -c "$1"';
  child = cp.spawn('sh', config.foreground ? ['-c', config.command] : ['-c', lowPriority, 'feedback', config.command], { cwd: config.cwd, detached: true, stdio: 'inherit' });
  const watch = fs.watch(config.directory, () => { if (fs.existsSync(stopFile)) stop(); });
  const poll = setInterval(() => { rememberChildren(); if (foreground()) stop(true); }, 100);
  const terminate = () => stop();
  process.on('SIGINT', terminate);
  process.on('SIGTERM', terminate);
  process.on('exit', terminate);
  const ownedAlive = () => {
    if (process.platform !== 'linux') return false;
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z' || fields[0] === 'X') continue;
        if (owned.get(Number(pid)) === fields[19] || Number(fields[2]) === child?.pid) return true;
      } catch (_) {}
    }
    return false;
  };
  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    stop();
    watch.close();
    clearInterval(poll);
    process.off('SIGINT', terminate);
    process.off('SIGTERM', terminate);
    process.off('exit', terminate);
    process.exitCode = code;
    const deadline = Date.now() + 10000;
    const settle = () => { if (ownedAlive() && Date.now() < deadline) setTimeout(settle, 20); };
    settle();
  };
  child.on('error', () => finish(1));
  child.on('close', (code) => finish(done ? 125 : (code ?? 1)));
  if (fs.existsSync(stopFile)) stop();
}`

// FeedbackProcessSource builds a self-contained native Node supervisor script for RunPlaywrightFeedback.
func FeedbackProcessSource(config FeedbackProcessOptions) string {
	encoded, _ := json.Marshal(config)
	return fmt.Sprintf("(%s)(require,%s);\n", feedbackProcessFnSource, string(encoded))
}

// IsPlaywrightFeedbackSource reports whether path can alter markup, copy, styling, or local runner config.
func IsPlaywrightFeedbackSource(path string) bool {
	return fbSourceExtRE.MatchString(path)
}

func feedbackSettledClean(result PlaywrightFeedbackResult) bool {
	return result.Status == "passed" || result.Status == "skipped"
}

func feedbackRunnerOutput(text string) string {
	var lines []string
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && !fbNpmNoticeRE.MatchString(trimmed) {
			lines = append(lines, line)
		}
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

func feedbackRecordedTestIDs(text string) []string {
	if len(text) > 200_000 {
		return nil
	}
	var value struct {
		FailedTests []any `json:"failedTests"`
	}
	if json.Unmarshal([]byte(text), &value) != nil {
		return nil
	}
	var ids []string
	for _, item := range value.FailedTests {
		if s, ok := item.(string); ok && len(s) <= 200 {
			ids = append(ids, s)
		}
	}
	return ids
}

func feedbackFailedTestsRecord(ids []string) string {
	seen := make(map[string]bool)
	var distinct []string
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			distinct = append(distinct, id)
		}
	}
	if len(distinct) == 0 {
		return ""
	}
	encoded, _ := json.Marshal(struct {
		Status      string   `json:"status"`
		FailedTests []string `json:"failedTests"`
	}{Status: "failed", FailedTests: distinct})
	return string(encoded)
}

func feedbackLastRunRecord(text string) string {
	return feedbackFailedTestsRecord(feedbackRecordedTestIDs(text))
}

func posixResolve(parts ...string) string {
	resolved := ""
	for i := len(parts) - 1; i >= 0; i-- {
		p := parts[i]
		if p == "" {
			continue
		}
		if resolved == "" {
			resolved = p
		} else {
			resolved = posixpath.Join(p, resolved)
		}
		if strings.HasPrefix(p, "/") {
			break
		}
	}
	if !strings.HasPrefix(resolved, "/") {
		resolved = "/" + resolved
	}
	return posixpath.Clean(resolved)
}

type feedbackCheckFlight struct {
	done    chan struct{}
	results []PlaywrightFeedbackResult
	err     error
}

type playwrightFeedbackEngine struct {
	mu              sync.Mutex
	options         PlaywrightFeedbackOptions
	revision        int
	stopped         bool
	root            string
	testRoots       []string
	commands        map[string]string
	failing         map[string]bool
	failingOrder    []string
	outcomes        map[string]PlaywrightFeedbackResult
	failedRecords   map[string]string
	serialGroups    map[string][][]string
	revisionSources map[string]bool
	revSourceOrder  []string
	activeCancel    context.CancelFunc
	checking        *feedbackCheckFlight
}

// CreatePlaywrightFeedback creates a write-tracking, checkpoint-driven native Playwright feedback engine.
func CreatePlaywrightFeedback(options PlaywrightFeedbackOptions) PlaywrightFeedback {
	return &playwrightFeedbackEngine{
		options:         options,
		commands:        make(map[string]string),
		failing:         make(map[string]bool),
		outcomes:        make(map[string]PlaywrightFeedbackResult),
		failedRecords:   make(map[string]string),
		serialGroups:    make(map[string][][]string),
		revisionSources: make(map[string]bool),
	}
}

func (e *playwrightFeedbackEngine) addFailingLocked(path string) {
	if !e.failing[path] {
		e.failing[path] = true
		e.failingOrder = append(e.failingOrder, path)
	}
}

func (e *playwrightFeedbackEngine) removeFailingLocked(path string) {
	if !e.failing[path] {
		return
	}
	delete(e.failing, path)
	e.failingOrder = slices.DeleteFunc(e.failingOrder, func(s string) bool { return s == path })
}

func (e *playwrightFeedbackEngine) learnGroupsLocked(path string, result PlaywrightFeedbackResult) {
	if len(result.SerialGroups) > 0 {
		e.serialGroups[path] = JoinSerialGroups(e.serialGroups[path], result.SerialGroups)
	}
}

func (e *playwrightFeedbackEngine) groupedLocked(path string, ids []string) string {
	return feedbackFailedTestsRecord(WithSerialGroups(ids, e.serialGroups[path]))
}

func (e *playwrightFeedbackEngine) rememberLocked(path string, result PlaywrightFeedbackResult) {
	rec := ""
	if result.LastRun != "" {
		rec = e.groupedLocked(path, feedbackRecordedTestIDs(result.LastRun))
	}
	if rec != "" {
		e.failedRecords[path] = rec
	} else {
		delete(e.failedRecords, path)
	}
}

func (e *playwrightFeedbackEngine) rememberSelectionLocked(path string, result PlaywrightFeedbackResult) {
	var failedNow []string
	if result.LastRun != "" {
		failedNow = feedbackRecordedTestIDs(result.LastRun)
	}
	passedSet := make(map[string]bool, len(result.PassedTests))
	for _, id := range result.PassedTests {
		passedSet[id] = true
	}
	if len(failedNow) == 0 && len(passedSet) == 0 {
		return
	}
	known := e.failedRecords[path]
	var combined []string
	if known != "" {
		for _, id := range feedbackRecordedTestIDs(known) {
			if !passedSet[id] {
				combined = append(combined, id)
			}
		}
	}
	combined = append(combined, failedNow...)
	merged := e.groupedLocked(path, combined)
	if merged != "" {
		e.addFailingLocked(path)
		e.failedRecords[path] = merged
	} else if known != "" {
		e.removeFailingLocked(path)
		delete(e.failedRecords, path)
	}
}

func (e *playwrightFeedbackEngine) learnProjectLocked(project FeedbackProject) {
	e.root = project.Root
	if len(project.TestRoots) > 0 {
		e.testRoots = make([]string, len(project.TestRoots))
		for i, input := range project.TestRoots {
			e.testRoots[i] = posixResolve(input)
		}
	} else {
		e.testRoots = nil
	}
	for _, spec := range project.Specs {
		idBytes, _ := json.Marshal([]string{spec.Cwd, spec.Command})
		identity := string(idBytes)
		prev, existed := e.commands[spec.Path]
		e.commands[spec.Path] = identity
		if !existed || prev == identity {
			continue
		}
		delete(e.failedRecords, spec.Path)
		delete(e.serialGroups, spec.Path)
		delete(e.outcomes, spec.Path)
	}
}

func (e *playwrightFeedbackEngine) Changed(paths []string) {
	e.mu.Lock()
	if e.stopped || len(paths) == 0 {
		e.mu.Unlock()
		return
	}
	e.revision++
	invalidateIdentities := false
	for _, p := range paths {
		abs := p
		if e.root != "" {
			abs = posixResolve(e.root, p)
		}
		if _, isSpec := e.commands[abs]; isSpec {
			invalidateIdentities = true
			break
		}
		for _, root := range e.testRoots {
			if root == "/" || abs == root || strings.HasPrefix(abs, root+"/") {
				invalidateIdentities = true
				break
			}
		}
		if invalidateIdentities {
			break
		}
	}
	if invalidateIdentities {
		clear(e.failedRecords)
		clear(e.serialGroups)
	}
	for _, p := range paths {
		if !e.revisionSources[p] {
			e.revisionSources[p] = true
			e.revSourceOrder = append(e.revSourceOrder, p)
		}
	}
	clear(e.outcomes)
	cancel := e.activeCancel
	e.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (e *playwrightFeedbackEngine) FailingSpecs() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.Clone(e.failingOrder)
}

func (e *playwrightFeedbackEngine) Revision() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.revision
}

func (e *playwrightFeedbackEngine) Record(results []PlaywrightFeedbackResult, at int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.stopped || at != e.revision {
		return
	}
	for _, result := range results {
		if result.Status != "failed" && !feedbackSettledClean(result) {
			continue
		}
		e.learnGroupsLocked(result.Spec, result)
		if result.Selection == "" {
			copied := result
			copied.Revision = e.revision
			e.outcomes[result.Spec] = copied
		} else {
			delete(e.outcomes, result.Spec)
		}
		if result.Selection != "" {
			e.rememberSelectionLocked(result.Spec, result)
			if result.Status == "failed" && result.LastRun == "" {
				e.addFailingLocked(result.Spec)
				delete(e.failedRecords, result.Spec)
			}
		} else if result.Status == "failed" {
			e.addFailingLocked(result.Spec)
			e.rememberLocked(result.Spec, result)
		} else {
			e.removeFailingLocked(result.Spec)
			delete(e.failedRecords, result.Spec)
		}
	}
}

func (e *playwrightFeedbackEngine) Close() error {
	e.mu.Lock()
	e.stopped = true
	cancel := e.activeCancel
	flight := e.checking
	e.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if flight != nil {
		<-flight.done
	}
	return nil
}

func (e *playwrightFeedbackEngine) Check(ctx context.Context, checkOptions *PlaywrightFeedbackCheckOptions) ([]PlaywrightFeedbackResult, error) {
	failedOnly := checkOptions != nil && checkOptions.FailedOnly

	e.mu.Lock()
	if e.checking != nil {
		flight := e.checking
		e.mu.Unlock()
		<-flight.done
		return slices.Clone(flight.results), flight.err
	}
	if e.stopped {
		e.mu.Unlock()
		return []PlaywrightFeedbackResult{}, nil
	}
	if failedOnly && len(e.failing) == 0 {
		e.mu.Unlock()
		return []PlaywrightFeedbackResult{}, nil
	}
	version := e.revision
	runCtx, cancel := context.WithCancel(ctx)
	flight := &feedbackCheckFlight{done: make(chan struct{})}
	e.checking = flight
	e.activeCancel = cancel
	e.mu.Unlock()

	defer func() {
		cancel()
		e.mu.Lock()
		e.activeCancel = nil
		e.checking = nil
		e.mu.Unlock()
		close(flight.done)
	}()

	isAborted := func() bool {
		e.mu.Lock()
		aborted := e.stopped || runCtx.Err() != nil || version != e.revision
		e.mu.Unlock()
		return aborted
	}

	project, err := e.options.Load(runCtx)
	if err != nil {
		if isAborted() {
			flight.results = []PlaywrightFeedbackResult{}
			return []PlaywrightFeedbackResult{}, nil
		}
		flight.err = err
		return nil, err
	}
	if isAborted() {
		flight.results = []PlaywrightFeedbackResult{}
		return []PlaywrightFeedbackResult{}, nil
	}

	e.mu.Lock()
	e.learnProjectLocked(project)
	paths := make([]string, len(e.revSourceOrder))
	for i, p := range e.revSourceOrder {
		if project.Root != "" {
			paths[i] = posixResolve(project.Root, p)
		} else {
			paths[i] = p
		}
	}
	allSelected := SelectFeedbackSpecs(project, paths)
	var selected []SelectedFeedbackSpec
	for _, item := range allSelected {
		if !failedOnly || e.failing[item.Spec.Path] {
			selected = append(selected, item)
		}
	}
	sort.SliceStable(selected, func(i, j int) bool {
		fi := e.failing[selected[i].Spec.Path]
		fj := e.failing[selected[j].Spec.Path]
		return fi && !fj
	})
	e.mu.Unlock()

	var results []PlaywrightFeedbackResult
	for _, item := range selected {
		if isAborted() {
			break
		}
		spec := item.Spec
		sourceFiles := item.SourceFiles

		e.mu.Lock()
		cached, hasCached := e.outcomes[spec.Path]
		record := ""
		if failedOnly {
			if stored := e.failedRecords[spec.Path]; stored != "" {
				record = e.groupedLocked(spec.Path, feedbackRecordedTestIDs(stored))
			}
		}
		e.mu.Unlock()

		var result PlaywrightFeedbackResult
		hasResult := hasCached
		if hasCached {
			result = cached
		}
		answered := false

		if (!hasResult || !feedbackSettledClean(result)) && record != "" {
			known, runErr := e.options.Run(runCtx, spec, sourceFiles, version, func(PlaywrightFeedbackResult) {}, record)
			if runErr != nil && isAborted() {
				break
			}
			if runErr != nil {
				flight.err = runErr
				return nil, runErr
			}
			e.mu.Lock()
			e.learnGroupsLocked(spec.Path, known)
			aborted := e.stopped || runCtx.Err() != nil || version != e.revision
			e.mu.Unlock()
			if aborted {
				break
			}
			if e.options.OnResult != nil {
				e.options.OnResult(known)
			}
			if known.Selection == "last-failed" && known.Status == "failed" {
				results = append(results, known)
				e.mu.Lock()
				e.addFailingLocked(spec.Path)
				e.rememberLocked(spec.Path, known)
				e.mu.Unlock()
				continue
			}
			if known.Selection == "last-failed" && feedbackSettledClean(known) {
				results = append(results, known)
				e.mu.Lock()
				e.removeFailingLocked(spec.Path)
				delete(e.failedRecords, spec.Path)
				e.mu.Unlock()
				continue
			}
			if known.Selection == "last-failed" {
				e.mu.Lock()
				delete(e.failedRecords, spec.Path)
				e.mu.Unlock()
			} else {
				result = known
				hasResult = true
				answered = true
				e.mu.Lock()
				e.outcomes[spec.Path] = known
				e.mu.Unlock()
			}
		}

		if !hasResult || (!answered && !feedbackSettledClean(result)) {
			res, runErr := e.options.Run(runCtx, spec, sourceFiles, version, func(PlaywrightFeedbackResult) {}, "")
			if runErr != nil && isAborted() {
				break
			}
			if runErr != nil {
				flight.err = runErr
				return nil, runErr
			}
			e.mu.Lock()
			e.learnGroupsLocked(spec.Path, res)
			aborted := e.stopped || runCtx.Err() != nil || version != e.revision
			if !aborted {
				e.outcomes[spec.Path] = res
			}
			e.mu.Unlock()
			if aborted {
				break
			}
			if e.options.OnResult != nil {
				e.options.OnResult(res)
			}
			result = res
		}

		results = append(results, result)
		if result.Status == "failed" {
			e.mu.Lock()
			e.addFailingLocked(spec.Path)
			e.rememberLocked(spec.Path, result)
			e.mu.Unlock()
			if failedOnly {
				continue
			}
		}
		if !feedbackSettledClean(result) {
			break
		}
		e.mu.Lock()
		e.removeFailingLocked(spec.Path)
		delete(e.failedRecords, spec.Path)
		e.mu.Unlock()
	}

	if isAborted() {
		flight.results = []PlaywrightFeedbackResult{}
		return []PlaywrightFeedbackResult{}, nil
	}
	if results == nil {
		results = []PlaywrightFeedbackResult{}
	}
	flight.results = results
	return slices.Clone(results), nil
}

// ReadFeedbackSources reads source roots and supplied spec/helper paths in one backend round trip.
func ReadFeedbackSources(ctx context.Context, backend ExecutionBackend, sourceRoots []string, suiteFiles []string) ([]FeedbackSource, error) {
	if backend == nil || (len(sourceRoots) == 0 && len(suiteFiles) == 0) {
		return []FeedbackSource{}, nil
	}
	allPaths := make([]string, 0, len(sourceRoots)+len(suiteFiles))
	allPaths = append(allPaths, sourceRoots...)
	allPaths = append(allPaths, suiteFiles...)
	encodedPaths, _ := json.Marshal(allPaths)
	program := fmt.Sprintf(`const fs=require('node:fs'),p=require('node:path');const seen=new Set(),out=[];let bytes=0;
const read=f=>{if(seen.has(f)||out.length>=1000||bytes>=4000000)return;seen.add(f);try{const s=fs.lstatSync(f);if(s.isSymbolicLink())return;if(s.isDirectory()){for(const n of fs.readdirSync(f))if(!['node_modules','.git','dist','build'].includes(n))read(p.join(f,n));}else if(/\.[cm]?[jt]sx?$/.test(f)&&s.size<=250000){const content=fs.readFileSync(f,'utf8');bytes+=content.length;out.push({path:f,content});}}catch{}};
for(const f of %s)read(f);process.stdout.write(JSON.stringify(out));`, string(encodedPaths))
	res, err := backend.Run(ctx, "node -e "+ShellQuote(program), &ExecOptions{Timeout: 10_000})
	if err != nil || res.ExitCode != 0 {
		return []FeedbackSource{}, nil
	}
	var out []FeedbackSource
	if json.Unmarshal([]byte(res.Stdout), &out) != nil || out == nil {
		return []FeedbackSource{}, nil
	}
	return out, nil
}

// RunPlaywrightFeedbackOptions configures RunPlaywrightFeedback.
type RunPlaywrightFeedbackOptions struct {
	Command     func(flags []string) string
	ScratchRoot string
	TimeoutMS   int
	Emit        func(PlaywrightFeedbackResult)
	PollMS      int
	Foreground  bool
	LastFailed  string
}

// RunPlaywrightFeedback runs one spec's native Playwright command with private reporter,
// JSON report, and last-run tracking files under an ExecutionBackend.
func RunPlaywrightFeedback(
	ctx context.Context,
	backend ExecutionBackend,
	spec FeedbackSpec,
	sourceFiles []string,
	revision int,
	options RunPlaywrightFeedbackOptions,
) PlaywrightFeedbackResult {
	started := time.Now()
	scratchRoot := options.ScratchRoot
	if scratchRoot == "" {
		baseTmp := "/tmp"
		if backend.HostFS() {
			baseTmp = os.TempDir()
		}
		scratchRoot = posixpath.Join(baseTmp, "molecule-playwright-feedback")
	}
	dir := posixpath.Join(scratchRoot, uuid.New())
	reportPath := posixpath.Join(dir, "report.json")
	reporterPath := posixpath.Join(dir, "feedback-reporter.cjs")
	eventsPath := posixpath.Join(dir, "failures.jsonl")
	lastRunPath := posixpath.Join(dir, "last-run.json")
	known := ""
	if options.LastFailed != "" {
		known = feedbackLastRunRecord(options.LastFailed)
	}
	timeoutMS := options.TimeoutMS
	if timeoutMS <= 0 {
		timeoutMS = 120_000
	}
	selection := ""
	if known != "" {
		selection = "last-failed"
	}
	makeBase := func() PlaywrightFeedbackResult {
		return PlaywrightFeedbackResult{
			Spec:       spec.Path,
			Revision:   revision,
			Failures:   []PlaywrightFeedbackFailure{},
			Selection:  selection,
			DurationMS: time.Since(started).Milliseconds(),
		}
	}
	unavailable := func(reason string) PlaywrightFeedbackResult {
		r := makeBase()
		r.Status = "unavailable"
		r.Reason = reason
		return r
	}

	flags := []string{
		"--reporter=" + ShellQuote(reporterPath+",json"),
		"--workers=1",
		"--retries=0",
		fmt.Sprintf("--global-timeout=%d", timeoutMS),
		"--output=" + ShellQuote(posixpath.Join(dir, "results")),
	}
	if options.Foreground && known == "" {
		flags = append(flags, "--max-failures=1")
	}
	if known != "" {
		flags = append(flags, "--last-failed")
	}
	nativeCmd := options.Command(flags)
	command := fmt.Sprintf(
		"export MOL_TEST_INTERNAL=1 PLAYWRIGHT_JSON_OUTPUT_FILE=%s PLAYWRIGHT_LAST_RUN_OUTPUT_FILE=%s MOL_TEST_FEEDBACK_EVENTS=%s; node %s",
		ShellQuote(reportPath), ShellQuote(lastRunPath), ShellQuote(eventsPath), ShellQuote(posixpath.Join(dir, "run.cjs")),
	)

	var cancelOnce sync.Once
	cancelDone := make(chan struct{})
	cancelStarted := false
	var cancelMu sync.Mutex
	triggerCancel := func() {
		cancelOnce.Do(func() {
			cancelMu.Lock()
			cancelStarted = true
			cancelMu.Unlock()
			go func() {
				defer close(cancelDone)
				bgCtx, bgCancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer bgCancel()
				_ = backend.WriteFile(bgCtx, posixpath.Join(dir, "stop"), "")
			}()
		})
	}

	var yieldReason string
	makeCancelled := func() PlaywrightFeedbackResult {
		r := makeBase()
		r.Status = "cancelled"
		if ctx.Err() != nil {
			r.Reason = "cancelled by host"
		} else if yieldReason != "" {
			r.Reason = yieldReason
		}
		return r
	}

	var stateMu sync.Mutex
	emitted := make(map[string]bool)
	nativeFailures := make(map[string]PlaywrightFeedbackFailure)
	var nativeFailureOrder []string
	failedIDs := make(map[string]bool)
	var failedIDOrder []string
	passedIDs := make(map[string]bool)
	var passedIDOrder []string
	var selectedIDs []string
	hasSelected := false
	var dispatchedAt time.Time
	testResults := make(map[string]FeedbackTestOutcome)
	var testResultOrder []string
	var serial [][]string

	readEvents := func() {
		readCtx, readCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer readCancel()
		text, err := backend.ReadFile(readCtx, eventsPath)
		if err != nil {
			return
		}
		ended := ParseNativeTestOutcomes(text)
		failures := NativeFeedbackFailures(text, sourceFiles)

		stateMu.Lock()
		baseMS := float64(dispatchedAt.UnixNano()) / 1e6
		var freshTests []FeedbackTestOutcome
		for _, t := range ended.Tests {
			outcome := FeedbackTestOutcome{
				ID:           t.ID,
				Status:       t.Status,
				StartedAfter: baseMS + t.StartedAfterMS,
			}
			if _, exists := testResults[t.ID]; !exists {
				freshTests = append(freshTests, outcome)
				testResultOrder = append(testResultOrder, t.ID)
			}
			testResults[t.ID] = outcome
		}
		for _, id := range ended.Failed {
			if !failedIDs[id] {
				failedIDs[id] = true
				failedIDOrder = append(failedIDOrder, id)
			}
		}
		for _, id := range ended.Passed {
			if !passedIDs[id] {
				passedIDs[id] = true
				passedIDOrder = append(passedIDOrder, id)
			}
		}
		if ended.Selected != nil {
			selectedIDs = slices.Clone(ended.Selected)
			hasSelected = true
			serial = make([][]string, len(ended.Serial))
			for i, g := range ended.Serial {
				serial[i] = slices.Clone(g)
			}
		}
		var toEmit []PlaywrightFeedbackResult
		for _, failure := range failures {
			idBytes, _ := json.Marshal(failure)
			identity := string(idBytes)
			if _, exists := nativeFailures[identity]; !exists {
				nativeFailureOrder = append(nativeFailureOrder, identity)
			}
			nativeFailures[identity] = failure
			if emitted[identity] {
				continue
			}
			emitted[identity] = true
			if ctx.Err() == nil && options.Emit != nil {
				ev := makeBase()
				ev.Failures = []PlaywrightFeedbackFailure{failure}
				ev.Tests = slices.Clone(freshTests)
				if hasSelected {
					ev.SelectedTests = slices.Clone(selectedIDs)
				}
				ev.Status = "failed"
				toEmit = append(toEmit, ev)
			}
		}
		stateMu.Unlock()

		for _, ev := range toEmit {
			options.Emit(ev)
		}
	}

	applyGroups := func(r *PlaywrightFeedbackResult) {
		stateMu.Lock()
		defer stateMu.Unlock()
		if len(serial) > 0 {
			r.SerialGroups = make([][]string, len(serial))
			for i, g := range serial {
				r.SerialGroups[i] = slices.Clone(g)
			}
		}
		tests := make([]FeedbackTestOutcome, 0, len(testResultOrder))
		for _, id := range testResultOrder {
			tests = append(tests, testResults[id])
		}
		r.Tests = tests
		if hasSelected {
			r.SelectedTests = slices.Clone(selectedIDs)
		}
	}

	groupedIDs := func(ids []string) string {
		stateMu.Lock()
		s := serial
		stateMu.Unlock()
		return feedbackFailedTestsRecord(WithSerialGroups(ids, s))
	}

	stopPollCh := make(chan struct{})
	pollDoneCh := make(chan struct{})
	pollStarted := false
	stopPolling := func() {
		if pollStarted {
			select {
			case <-stopPollCh:
			default:
				close(stopPollCh)
			}
			<-pollDoneCh
		}
	}

	stoppedEarly := func() PlaywrightFeedbackResult {
		stopPolling()
		readEvents()
		r := makeCancelled()
		stateMu.Lock()
		fIDs := slices.Clone(failedIDOrder)
		pIDs := slices.Clone(passedIDOrder)
		stateMu.Unlock()
		if rec := groupedIDs(fIDs); rec != "" {
			r.LastRun = rec
		}
		if len(pIDs) > 0 {
			r.PassedTests = pIDs
		}
		applyGroups(&r)
		return r
	}

	defer func() {
		stopPolling()
		cancelMu.Lock()
		cs := cancelStarted
		cancelMu.Unlock()
		if cs {
			<-cancelDone
		}
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		rmCode, _ := json.Marshal(dir)
		_, _ = backend.Run(cleanCtx, "node -e "+ShellQuote(fmt.Sprintf("require('node:fs').rmSync(%s,{recursive:true,force:true})", string(rmCode))), &ExecOptions{Timeout: 5_000})
	}()

	if ctx.Err() != nil {
		return makeCancelled()
	}

	dirJSON, _ := json.Marshal(dir)
	_, _ = backend.Run(ctx, "node -e "+ShellQuote(fmt.Sprintf("require('node:fs').mkdirSync(%s,{recursive:true,mode:0o700})", string(dirJSON))), &ExecOptions{Timeout: 5_000})
	if err := backend.WriteFile(ctx, reporterPath, FeedbackReporterSource()); err != nil {
		if ctx.Err() != nil {
			return makeCancelled()
		}
		return unavailable(RedactSecrets(err.Error()))
	}
	if known != "" {
		if err := backend.WriteFile(ctx, lastRunPath, known); err != nil {
			if ctx.Err() != nil {
				return makeCancelled()
			}
			return unavailable(RedactSecrets(err.Error()))
		}
	}
	procSrc := FeedbackProcessSource(FeedbackProcessOptions{
		Command:    nativeCmd,
		Cwd:        spec.Cwd,
		Root:       backend.ProjectRoot(),
		Directory:  dir,
		Foreground: options.Foreground,
	})
	if err := backend.WriteFile(ctx, posixpath.Join(dir, "run.cjs"), procSrc); err != nil {
		if ctx.Err() != nil {
			return makeCancelled()
		}
		return unavailable(RedactSecrets(err.Error()))
	}

	stopWatchCtx, stopWatchCancel := context.WithCancel(context.Background())
	defer stopWatchCancel()
	go func() {
		select {
		case <-ctx.Done():
			triggerCancel()
		case <-stopWatchCtx.Done():
		}
	}()

	if ctx.Err() != nil {
		triggerCancel()
		<-cancelDone
		return makeCancelled()
	}

	if options.Emit != nil {
		pollStarted = true
		pollMS := options.PollMS
		if pollMS <= 0 {
			pollMS = 1000
		}
		go func() {
			defer close(pollDoneCh)
			readEvents()
			ticker := time.NewTicker(time.Duration(pollMS) * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-stopPollCh:
					return
				case <-ticker.C:
					readEvents()
				}
			}
		}()
	}

	dispatchedAt = time.Now()
	runRes, runErr := backend.Run(ctx, command, &ExecOptions{
		Cwd:      spec.Cwd,
		Timeout:  timeoutMS + 10_000,
		BudgetMS: timeoutMS + 5_000,
	})
	if ctx.Err() != nil {
		return stoppedEarly()
	}
	if runErr != nil {
		return unavailable(RedactSecrets(runErr.Error()))
	}

	if yieldedText, err := backend.ReadFile(ctx, posixpath.Join(dir, "yielded")); err == nil && yieldedText == "foreground" {
		if reasonText, err := backend.ReadFile(ctx, posixpath.Join(dir, "yield-reason.json")); err == nil {
			var r struct {
				PID  *float64 `json:"pid"`
				Kind *string  `json:"kind"`
			}
			if json.Unmarshal([]byte(reasonText), &r) == nil && r.PID != nil && r.Kind != nil {
				yieldReason = fmt.Sprintf("yielded to %s (pid %d)", *r.Kind, int(*r.PID))
			}
		}
		return stoppedEarly()
	}

	stopPolling()
	readEvents()

	lastRun := ""
	if lrText, err := backend.ReadFile(ctx, lastRunPath); err == nil {
		lastRun = groupedIDs(feedbackRecordedTestIDs(lrText))
	}

	attachRecord := func(r *PlaywrightFeedbackResult) {
		if lastRun != "" {
			r.LastRun = lastRun
		}
		stateMu.Lock()
		pIDs := slices.Clone(passedIDOrder)
		stateMu.Unlock()
		if known != "" && len(pIDs) > 0 {
			r.PassedTests = pIDs
		}
		applyGroups(r)
	}

	collectFailures := func() []PlaywrightFeedbackFailure {
		stateMu.Lock()
		defer stateMu.Unlock()
		out := make([]PlaywrightFeedbackFailure, 0, len(nativeFailureOrder))
		for _, key := range nativeFailureOrder {
			out = append(out, nativeFailures[key])
		}
		return out
	}

	reportText, err := backend.ReadFile(ctx, reportPath)
	if err != nil {
		failures := collectFailures()
		if len(failures) > 0 {
			r := makeBase()
			attachRecord(&r)
			r.Failures = failures
			r.Status = "failed"
			return r
		}
		rawOut := runRes.Stderr
		if rawOut == "" {
			rawOut = runRes.Stdout
		}
		trimmed := strings.TrimSpace(rawOut)
		if len(trimmed) > 2000 {
			trimmed = trimUTF8(trimmed, 2000)
		}
		return unavailable("the native runner produced no JSON report: " + RedactSecrets(trimmed))
	}

	report := SummarizePlaywrightReport(reportText, reportPath, RedactSecrets)
	failures := collectFailures()
	if len(failures) > 0 {
		r := makeBase()
		attachRecord(&r)
		r.Failures = failures
		r.NativeStats = report.Stats
		r.Status = "failed"
		return r
	}

	stats := report.Stats
	if report.Status == PlaywrightReportComplete && stats != nil && runRes.ExitCode == 0 &&
		stats.Expected+stats.Unexpected+stats.Flaky == 0 && stats.Skipped > 0 {
		r := makeBase()
		attachRecord(&r)
		r.NativeStats = stats
		r.Status = "skipped"
		r.Reason = fmt.Sprintf("every selected test skipped itself (%g skipped)", stats.Skipped)
		return r
	}

	if report.Status != PlaywrightReportComplete || stats == nil || stats.Expected+stats.Unexpected+stats.Flaky == 0 {
		var rawReport struct {
			Errors []struct {
				Message string `json:"message"`
			} `json:"errors"`
		}
		_ = json.Unmarshal([]byte(reportText), &rawReport)
		var msgs []string
		for _, e := range rawReport.Errors {
			msgs = append(msgs, e.Message)
		}
		detail := strings.Join(msgs, "\n")
		if detail == "" {
			detail = report.Reason
		}
		if detail == "" {
			detail = feedbackRunnerOutput(runRes.Stderr)
		}
		if detail == "" {
			if stats != nil {
				detail = fmt.Sprintf("the runner executed no test (%g skipped, exit code %d)", stats.Skipped, runRes.ExitCode)
			} else {
				detail = "zero executed tests"
			}
		}
		if len(detail) > 2000 {
			detail = trimUTF8(detail, 2000)
		}
		r := unavailable("the native runner did not complete every selected test: " + RedactSecrets(detail))
		r.NativeStats = stats
		return r
	}

	if runRes.ExitCode != 0 || stats.Unexpected != 0 || stats.Flaky != 0 {
		return unavailable("the native run failed outside a locator assertion")
	}

	r := makeBase()
	attachRecord(&r)
	r.NativeStats = stats
	r.Status = "passed"
	return r
}
