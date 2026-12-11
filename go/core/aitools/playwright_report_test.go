package aitools

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func TestPlaywrightReportKeepsTheFailedAttempt(t *testing.T) {
	const report = `{
		"stats":{"expected":1,"skipped":0,"unexpected":0,"flaky":1,"duration":420},
		"suites":[{"title":"go-fixture.spec.ts","suites":[{"title":"Go app","specs":[{
			"id":"go-spec","title":"Go journey","file":"go-fixture.spec.ts","line":13,"column":4,
			"tests":[{"status":"flaky","projectName":"go-chromium","results":[
				{"status":"failed","retry":0,"duration":40,"error":{"message":"\u001b[31mGo fixture failed\u001b[0m go-test-secret"},
				 "attachments":[{"name":"screenshot","path":"go-run/screenshot.png","body":"go-inline-secret"},
				 {"name":"trace","path":"go-run/trace.zip","contentType":"application/zip"},{"name":"bad","path":null}]},
				{"status":"passed","retry":1,"duration":25,"attachments":[{"name":"trace","path":"go-success/trace.zip"}]}
			]}]
		}]}]}]
	}`
	sanitize := func(text string) string { return strings.ReplaceAll(text, "go-test-secret", "[redacted]") }
	result := SummarizePlaywrightReport(report, "go-report.playwright.json", sanitize)
	if result.Status != PlaywrightReportComplete || result.Stats == nil || result.Stats.Flaky != 1 || result.Stats.DurationMS != 420 || len(result.Failures) != 1 {
		t.Fatal("Playwright's actual tally or parsed failure was lost")
	}
	failure := result.Failures[0]
	if failure.ID == nil || *failure.ID != "go-spec" || failure.Project == nil || *failure.Project != "go-chromium" ||
		!slices.Equal(failure.TitlePath, []string{"Go app", "Go journey"}) || failure.Attempts != 2 || failure.Retry != 0 || failure.DurationMS != 40 ||
		failure.Error == nil || *failure.Error != "Go fixture failed [redacted]" || len(failure.Attachments) != 2 ||
		failure.Attachments[0].Path != "go-run/trace.zip" || failure.Attachments[1].Path != "go-run/screenshot.png" {
		t.Fatal("the report lost the failed attempt's identity, artifact priority, or sanitized error")
	}
	data, err := json.Marshal(result)
	if err != nil || strings.Contains(string(data), "go-inline-secret") || strings.Contains(string(data), "go-test-secret") || strings.Contains(string(data), "go-success") {
		t.Fatal("a bounded report exposed a body, secret, or artifact from the passing retry")
	}
	if result := SummarizePlaywrightReport(report, "go-report.playwright.json", nil); len(result.Failures) != 1 || result.Failures[0].Error != nil {
		t.Fatal("an app without a sanitizer received raw failure text")
	}
}

func TestPlaywrightReportBoundsDetailsAndPreservesMissingEvidence(t *testing.T) {
	var specs []string
	for index := range 14 {
		specs = append(specs, fmt.Sprintf(`{"title":"go-test-%02d","file":"go-suite.ts","line":%d,"column":1,"tests":[{"status":"unexpected"}]}`, index, index+1))
	}
	const stats = `{"expected":0,"skipped":0,"unexpected":15,"flaky":0,"duration":200}`
	result := SummarizePlaywrightReport(`{"stats":`+stats+`,"suites":[{"specs":[`+strings.Join(specs, ",")+`]}]}`, "go-fixture.json", nil)
	if result.Status != PlaywrightReportPartial || result.Stats == nil || result.Stats.Unexpected != 15 || len(result.Failures) != 12 ||
		result.OmittedFailures != 2 || !slices.Equal(result.OmittedFailureNames, []string{"go-suite.ts:13:1 › go-test-12", "go-suite.ts:14:1 › go-test-13"}) ||
		result.Reason != "the run’s stats name 15 failing test(s) but its tree lists 14" {
		t.Fatal("a shortened report was treated as complete or lost the omitted identities")
	}
	for _, input := range []struct {
		json, reason string
		status       PlaywrightReportStatus
		stats        bool
	}{
		{"\ufeff ", "the report file is empty", PlaywrightReportMalformed, false},
		{`{"stats": {`, "the report file is not valid JSON (it may be truncated)", PlaywrightReportMalformed, false},
		{`[]`, "the report is not a JSON object", PlaywrightReportMalformed, false},
		{`{"stats":` + stats + `}`, "the report carries no suite tree (the run was cut short)", PlaywrightReportPartial, false},
		{`{"stats":{"expected":1e1000},"suites":[]}`, "the report carries no run stats", PlaywrightReportPartial, false},
		{`{"stats":` + stats + `,"suites":[],"errors":[{},{}]}`, "the run reported 2 error(s) of its own", PlaywrightReportPartial, true},
	} {
		result := SummarizePlaywrightReport(input.json, "go-fixture.json", nil)
		if result.Status != input.status || result.Reason != input.reason || (result.Stats != nil) != input.stats || result.Failures == nil || len(result.Failures) != 0 {
			t.Fatal("a missing or invalid report incorrectly yielded runner evidence")
		}
	}
}

func TestPlaywrightReportHelpersAndCommandPath(t *testing.T) {
	if !ReportCarriesIdentities(PlaywrightReportComplete) || !ReportCarriesIdentities(PlaywrightReportPartial) ||
		ReportCarriesIdentities(PlaywrightReportMalformed) || ReportCarriesIdentities(PlaywrightReportMissing) {
		t.Fatal("ReportCarriesIdentities misclassified report status")
	}
	test := PlaywrightReportTest{
		Attachments: []PlaywrightReportAttachment{
			{Name: "empty", Path: ""},
			{Name: "trace", Path: "/workspace/test-results/auth-login/trace.zip"},
			{Name: "screenshot", Path: "/workspace/test-results/auth-login/shot.png"},
		},
	}
	if got := ReportTestAttachmentPaths(test); !slices.Equal(got, []string{
		"/workspace/test-results/auth-login/trace.zip",
		"/workspace/test-results/auth-login/shot.png",
	}) {
		t.Fatalf("unexpected attachment paths: %v", got)
	}
	if dir := ReportTestArtifactDir(test); dir != "/workspace/test-results/auth-login" {
		t.Fatalf("unexpected artifact dir: %q", dir)
	}
	if dir := ReportTestArtifactDir(PlaywrightReportTest{}); dir != "" {
		t.Fatalf("expected empty artifact dir for empty attachments, got %q", dir)
	}

	reportPath := PlaywrightReportPathFor("mol-bg-abc123")
	if reportPath != "/tmp/mol-bg-abc123.playwright.json" {
		t.Fatalf("unexpected report path: %q", reportPath)
	}
	for _, cmd := range []string{
		PlaywrightReportEnv + "=" + reportPath + " npx playwright test",
		"export " + PlaywrightReportEnv + "='" + reportPath + "'; npx playwright test",
		`cd app && ` + PlaywrightReportEnv + `="` + reportPath + `" npx playwright test`,
	} {
		if !CommandWritesReportTo(cmd, reportPath) {
			t.Errorf("expected CommandWritesReportTo true for %q", cmd)
		}
	}
	for _, cmd := range []string{
		PlaywrightReportEnv + "=" + reportPath + ".other npx playwright test",
		PlaywrightReportEnv + `='` + reportPath + `" npx playwright test`,
		"npx playwright test",
	} {
		if CommandWritesReportTo(cmd, reportPath) {
			t.Errorf("expected CommandWritesReportTo false for %q", cmd)
		}
	}
}
