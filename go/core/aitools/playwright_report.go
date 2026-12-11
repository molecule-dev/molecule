package aitools

import (
	"encoding/json"
	"fmt"
	"math"
	posixpath "path"
	"regexp"
	"sort"
	"strings"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const (
	PlaywrightReportEnv      = "PLAYWRIGHT_JSON_OUTPUT_FILE"
	PlaywrightReportSuffix   = ".playwright.json"
	maxPlaywrightReportChars = 8_000_000
	maxReportedFailures      = 12
	maxReportedAttachments   = 4
	maxReportedErrorChars    = 400
	maxReportedLabelChars    = 300
)

type PlaywrightReportStatus string

const (
	PlaywrightReportComplete  PlaywrightReportStatus = "complete"
	PlaywrightReportPartial   PlaywrightReportStatus = "partial"
	PlaywrightReportMalformed PlaywrightReportStatus = "malformed"
	PlaywrightReportMissing   PlaywrightReportStatus = "missing"
)

type PlaywrightReportAttachment struct {
	Name        string  `json:"name"`
	ContentType *string `json:"contentType"`
	Path        string  `json:"path"`
}

type PlaywrightReportTest struct {
	ID          *string                      `json:"id"`
	Project     *string                      `json:"project"`
	File        string                       `json:"file"`
	Line        float64                      `json:"line"`
	Column      float64                      `json:"column"`
	TitlePath   []string                     `json:"titlePath"`
	Title       string                       `json:"title"`
	Status      string                       `json:"status"`
	Attempts    int                          `json:"attempts"`
	Retry       float64                      `json:"retry"`
	DurationMS  float64                      `json:"durationMs"`
	Error       *string                      `json:"error"`
	Attachments []PlaywrightReportAttachment `json:"attachments"`
}

type PlaywrightReportStats struct {
	Expected   float64 `json:"expected"`
	Skipped    float64 `json:"skipped"`
	Unexpected float64 `json:"unexpected"`
	Flaky      float64 `json:"flaky"`
	DurationMS float64 `json:"durationMs"`
}

type PlaywrightRunReport struct {
	Status              PlaywrightReportStatus       `json:"status"`
	Path                string                       `json:"path"`
	Reason              string                       `json:"reason,omitempty"`
	Stats               *PlaywrightReportStats       `json:"stats"`
	Failures            []PlaywrightReportTest       `json:"failures"`
	OmittedFailures     int                          `json:"omittedFailures"`
	OmittedFailureNames []string                     `json:"omittedFailureNames,omitempty"`
	ArtifactRetention   *PlaywrightArtifactRetention `json:"artifactRetention,omitempty"`
}

type reportObject map[string]any

func reportRecord(value any) reportObject {
	record, _ := value.(map[string]any)
	return record
}

func (object reportObject) list(key string) []any {
	entries, _ := object[key].([]any)
	return entries
}

func (object reportObject) text(key string) string {
	value, _ := object[key].(string)
	return value
}

func (object reportObject) number(key string, fallback float64) float64 {
	n, ok := object[key].(json.Number)
	if !ok {
		return fallback
	}
	value, err := n.Float64()
	if err != nil || math.IsInf(value, 0) || math.IsNaN(value) {
		return fallback
	}
	return value
}

func optionalReportString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// SummarizePlaywrightReport reads a runner's JSON into a bounded diagnostic.
// The caller owns file access and supplies the text sanitizer for errors.
// Passing nil omits raw failure text while retaining test identities and artifacts.
func SummarizePlaywrightReport(text, path string, sanitize func(string) string) PlaywrightRunReport {
	result := PlaywrightRunReport{Path: path, Failures: []PlaywrightReportTest{}}
	if strings.TrimFunc(text, validation.JavaScriptWhitespace) == "" {
		result.Status, result.Reason = PlaywrightReportMalformed, "the report file is empty"
		return result
	}
	if reportLimitOffset(text, maxPlaywrightReportChars) < len(text) {
		result.Status = PlaywrightReportPartial
		result.Reason = fmt.Sprintf("the report is larger than %d characters and was not summarized", maxPlaywrightReportChars)
		return result
	}
	if !json.Valid([]byte(text)) {
		result.Status, result.Reason = PlaywrightReportMalformed, "the report file is not valid JSON (it may be truncated)"
		return result
	}
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var root any
	if decoder.Decode(&root) != nil {
		result.Status, result.Reason = PlaywrightReportMalformed, "the report file is not valid JSON (it may be truncated)"
		return result
	}
	report := reportRecord(root)
	if report == nil {
		result.Status, result.Reason = PlaywrightReportMalformed, "the report is not a JSON object"
		return result
	}
	suites := report.list("suites")
	if suites == nil {
		result.Status, result.Reason = PlaywrightReportPartial, "the report carries no suite tree (the run was cut short)"
		return result
	}
	collectPlaywrightFailures(&result, suites, sanitize)
	result.Stats = playwrightReportStats(reportRecord(report["stats"]))
	named := len(result.Failures) + result.OmittedFailures
	result.Status = PlaywrightReportPartial
	switch {
	case result.Stats == nil:
		result.Reason = "the report carries no run stats"
	case len(report.list("errors")) > 0:
		result.Reason = fmt.Sprintf("the run reported %d error(s) of its own", len(report.list("errors")))
	case float64(named) < result.Stats.Unexpected+result.Stats.Flaky:
		result.Reason = fmt.Sprintf("the run’s stats name %g failing test(s) but its tree lists %d", result.Stats.Unexpected+result.Stats.Flaky, named)
	default:
		result.Status = PlaywrightReportComplete
	}
	return result
}

func playwrightReportStats(record reportObject) *PlaywrightReportStats {
	missing := math.NaN()
	stats := PlaywrightReportStats{
		Expected: record.number("expected", missing), Skipped: record.number("skipped", missing),
		Unexpected: record.number("unexpected", missing), Flaky: record.number("flaky", missing), DurationMS: record.number("duration", missing),
	}
	if math.IsNaN(stats.Expected) || math.IsNaN(stats.Skipped) || math.IsNaN(stats.Unexpected) || math.IsNaN(stats.Flaky) || math.IsNaN(stats.DurationMS) {
		return nil
	}
	return &stats
}

func collectPlaywrightFailures(report *PlaywrightRunReport, suites []any, sanitize func(string) string) {
	type suiteFrame struct {
		suites []any
		depth  int
	}
	stack := []suiteFrame{{suites: suites}}
	var titles []string
	for len(stack) > 0 {
		frame := &stack[len(stack)-1]
		if len(frame.suites) == 0 {
			stack = stack[:len(stack)-1]
			continue
		}
		suite := reportRecord(frame.suites[0])
		frame.suites = frame.suites[1:]
		if suite == nil {
			continue
		}
		titles = titles[:frame.depth]
		if len(stack) > 1 && suite.text("title") != "" {
			titles = append(titles, boundPlaywrightLabel(suite.text("title")))
		}
		for _, entry := range suite.list("specs") {
			spec := reportRecord(entry)
			for _, rawTest := range spec.list("tests") {
				test := reportRecord(rawTest)
				status := test.text("status")
				attempts := test.list("results")
				result, attempt, failed := playwrightEvidenceAttempt(attempts)
				if status != "unexpected" && status != "flaky" && !failed {
					continue
				}
				addPlaywrightFailure(report, spec, test, result, titles, len(attempts), attempt, sanitize)
			}
		}
		if children := suite.list("suites"); len(children) > 0 {
			stack = append(stack, suiteFrame{suites: children, depth: len(titles)})
		}
	}
}

func playwrightEvidenceAttempt(results []any) (reportObject, int, bool) {
	var result reportObject
	var retry int
	var failed bool
	for index, entry := range results {
		object := reportRecord(entry)
		status := object.text("status")
		switch status {
		case "failed", "timedOut", "interrupted":
			failed = true
		}
		if status != "" && status != "passed" && status != "skipped" {
			result, retry = object, index
		}
	}
	if result == nil && len(results) > 0 {
		retry = len(results) - 1
		result = reportRecord(results[retry])
	}
	return result, retry, failed
}

func addPlaywrightFailure(report *PlaywrightRunReport, spec, test, attempt reportObject, parents []string, attempts, retry int, sanitize func(string) string) {
	title, file := boundPlaywrightLabel(spec.text("title")), boundPlaywrightLabel(spec.text("file"))
	titles := append([]string{}, parents...)
	if title != "" {
		titles = append(titles, title)
	}
	project := test.text("projectName")
	line, column := spec.number("line", 0), spec.number("column", 0)
	if len(report.Failures) >= maxReportedFailures {
		report.OmittedFailures++
		prefix := ""
		if project != "" {
			prefix = "[" + project + "] › "
		}
		report.OmittedFailureNames = append(report.OmittedFailureNames,
			fmt.Sprintf("%s%s:%g:%g › %s", prefix, file, line, column, strings.Join(titles, " › ")))
		return
	}
	if attempt == nil {
		retry = 0
	}
	report.Failures = append(report.Failures, PlaywrightReportTest{
		ID: optionalReportString(spec.text("id")), Project: optionalReportString(project), File: file, Line: line, Column: column,
		Title: title, TitlePath: titles, Status: test.text("status"), Attempts: attempts,
		Retry: attempt.number("retry", float64(retry)), DurationMS: attempt.number("duration", 0),
		Error: playwrightReportError(attempt, sanitize), Attachments: playwrightReportAttachments(attempt),
	})
}

func playwrightReportAttachments(attempt reportObject) []PlaywrightReportAttachment {
	attachments := []PlaywrightReportAttachment{}
	for _, entry := range attempt.list("attachments") {
		item := reportRecord(entry)
		if path := item.text("path"); path != "" {
			attachments = append(attachments, PlaywrightReportAttachment{Name: item.text("name"), ContentType: optionalReportString(item.text("contentType")), Path: boundPlaywrightLabel(path)})
		}
	}
	sort.SliceStable(attachments, func(i, j int) bool {
		return attachments[i].Name == "trace" && attachments[j].Name != "trace"
	})
	return attachments[:min(len(attachments), maxReportedAttachments)]
}

var playwrightANSICode = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)

func playwrightReportError(attempt reportObject, sanitize func(string) string) *string {
	if sanitize == nil {
		return nil
	}
	textOf := func(record reportObject) string {
		for _, field := range []string{"message", "value", "stack"} {
			if text := record.text(field); text != "" {
				return text
			}
		}
		return ""
	}
	var messages []string
	for _, entry := range attempt.list("errors") {
		if text := textOf(reportRecord(entry)); text != "" {
			messages = append(messages, text)
		}
	}
	text := strings.Join(messages, "\n\n")
	if text == "" {
		text = textOf(reportRecord(attempt["error"]))
	}
	if text == "" {
		return nil
	}
	safe := BoundedFailureText(sanitize(playwrightANSICode.ReplaceAllString(text, "")), maxReportedErrorChars)
	return &safe
}

func boundPlaywrightLabel(value string) string {
	if index := reportLimitOffset(value, maxReportedLabelChars); index < len(value) {
		return value[:index] + "…"
	}
	return value
}

func reportLimitOffset(text string, limit int) int {
	units := 0
	for index, r := range text {
		units++
		if r > 0xffff {
			units++
		}
		if units > limit {
			return index
		}
	}
	return len(text)
}

// ReportCarriesIdentities reports whether a report's parsed test identities and
// attachments come from the runner itself (complete or partial).
func ReportCarriesIdentities(status PlaywrightReportStatus) bool {
	return status == PlaywrightReportComplete || status == PlaywrightReportPartial
}

// ReportTestAttachmentPaths returns every non-empty attachment path recorded on a test.
func ReportTestAttachmentPaths(test PlaywrightReportTest) []string {
	paths := make([]string, 0, len(test.Attachments))
	for _, attachment := range test.Attachments {
		if attachment.Path != "" {
			paths = append(paths, attachment.Path)
		}
	}
	return paths
}

// ReportTestArtifactDir returns the POSIX directory of the first recorded attachment
// path for a test, or "" when none is recorded.
func ReportTestArtifactDir(test PlaywrightReportTest) string {
	for _, attachment := range test.Attachments {
		if attachment.Path != "" {
			return posixpath.Dir(attachment.Path)
		}
	}
	return ""
}

// CommandWritesReportTo reports whether a launched command sets PlaywrightReportEnv
// to the exact expectedPath (unquoted, single-quoted, or double-quoted).
func CommandWritesReportTo(command, expectedPath string) bool {
	escaped := regexp.QuoteMeta(expectedPath)
	for _, quote := range []string{"", `'`, `"`} {
		pattern := `(?:^|[\s;])` + PlaywrightReportEnv + `=` + quote + escaped + quote + `(?:[\s;]|$)`
		if regexp.MustCompile(pattern).MatchString(command) {
			return true
		}
	}
	return false
}

// PlaywrightReportPathFor returns the per-task machine report path beside its scratch files.
func PlaywrightReportPathFor(taskID string) string {
	return "/tmp/" + taskID + PlaywrightReportSuffix
}
