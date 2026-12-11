package aitools

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func TestPlaywrightArtifactsRetainBoundedPrivateCopies(t *testing.T) {
	directory := t.TempDir()
	project, err := OpenProject(directory, ProjectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = project.Close() })
	trace := filepath.Join(directory, "go-trace.zip")
	if err := os.WriteFile(trace, []byte("go-trace"), 0600); err != nil {
		t.Fatal(err)
	}
	large := filepath.Join(directory, "go-large.zip")
	file, err := os.Create(large)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(MaxRetainedAttachmentBytes + 1); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(directory, "go-linked.zip")
	if err := os.Symlink(trace, link); err != nil {
		t.Fatal(err)
	}
	report := PlaywrightRunReport{Status: PlaywrightReportComplete, Path: filepath.Join(directory, "go-report.json"),
		Stats: &PlaywrightReportStats{Unexpected: 1}, Failures: []PlaywrightReportTest{{Title: "go-failure", Status: "unexpected",
			Attachments: []PlaywrightReportAttachment{{Name: "trace", Path: trace}, {Name: "large", Path: large},
				{Name: "link", Path: link}, {Name: "relative", Path: "go-relative.zip"}}}}}
	var results [2]PlaywrightRunReport
	var group sync.WaitGroup
	for i := range results {
		group.Go(func() { results[i] = project.RetainPlaywrightArtifacts(t.Context(), report) })
	}
	group.Wait()
	first := results[0]
	if !reflect.DeepEqual(first, results[1]) || first.Status != report.Status || first.Stats.Unexpected != 1 || first.Failures[0].Title != "go-failure" ||
		len(first.Failures[0].Attachments) != 1 || len(report.Failures[0].Attachments) != 4 {
		t.Fatal("retention changed the verdict, mutated its input or published competing copies")
	}
	retention := first.ArtifactRetention
	if retention == nil || retention.Status != "partial" || retention.OmittedAttachments != 3 || retention.Bytes != int64(len("go-trace")) ||
		!strings.HasPrefix(retention.Directory, report.Path+".attachments-") {
		t.Fatal("the report did not account for unavailable attachments")
	}
	kept := first.Failures[0].Attachments[0].Path
	if filepath.Base(kept) != "go-trace.zip" || filepath.Dir(kept) != filepath.Join(retention.Directory, "0") {
		t.Fatal("the retained attachment changed its per-test path layout")
	}
	if info, err := os.Stat(kept); err != nil || info.Mode().Perm() != 0400 {
		t.Fatal("the retained attachment was not private and read-only")
	}
	if err := os.Remove(trace); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(kept); err != nil || string(data) != "go-trace" {
		t.Fatal("the retained bytes did not survive runner cleanup")
	}
	if again := project.RetainPlaywrightArtifacts(t.Context(), report); !reflect.DeepEqual(first, again) {
		t.Fatal("a later collector did not reuse the existing snapshot")
	}
}

func TestReadPlaywrightRunReportRetainsTheSanitizedFailure(t *testing.T) {
	directory := t.TempDir()
	project, err := OpenProject(directory, ProjectOptions{Secrets: []string{"go-fixture-private-value"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = project.Close() })
	trace := filepath.Join(directory, "trace.zip")
	if err := os.WriteFile(trace, []byte("go-trace"), 0600); err != nil {
		t.Fatal(err)
	}
	report := fmt.Sprintf(`{"stats":{"expected":0,"skipped":0,"unexpected":1,"flaky":0,"duration":15},
		"suites":[{"title":"go-suite","specs":[{"title":"go-failure","file":"go.spec.ts","tests":[{"status":"unexpected",
		"results":[{"status":"failed","error":{"message":"failure go-fixture-private-value"},
		"attachments":[{"name":"trace","path":%q}]}]}]}]}]}`, trace)
	if err := os.WriteFile(filepath.Join(directory, "go-report.json"), []byte(report), 0600); err != nil {
		t.Fatal(err)
	}
	result := project.ReadPlaywrightRunReport(t.Context(), "go-report.json")
	if result.Status != PlaywrightReportComplete || result.ArtifactRetention == nil || result.ArtifactRetention.Status != "retained" ||
		len(result.Failures) != 1 || result.Failures[0].Error == nil || *result.Failures[0].Error != "failure [REDACTED]" ||
		len(result.Failures[0].Attachments) != 1 || result.Failures[0].Attachments[0].Path == trace {
		t.Fatal("the project report did not preserve the sanitized failure and its own attachment")
	}
	if missing := project.ReadPlaywrightRunReport(t.Context(), "go-unavailable.json"); missing.Status != PlaywrightReportMissing {
		t.Fatal("a missing file was treated as a completed run")
	}
}

func TestPublishedPlaywrightArtifactRetention(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_GO_AI_TOOLS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published AI tools package")
	}
	directory := t.TempDir()
	project, err := OpenProject(directory, ProjectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = project.Close() })
	trace := filepath.Join(directory, "trace.zip")
	if err := os.WriteFile(trace, []byte("go-shared-trace"), 0600); err != nil {
		t.Fatal(err)
	}
	report := PlaywrightRunReport{Path: filepath.Join(directory, "go-report.json"), Status: PlaywrightReportComplete,
		Failures: []PlaywrightReportTest{{Attachments: []PlaywrightReportAttachment{{Name: "trace", Path: trace},
			{Name: "missing", Path: filepath.Join(directory, "go-missing.zip")}}}}}
	input, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedArtifactRetention, string(input))
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var expected PlaywrightRunReport
	if err != nil || json.Unmarshal(output, &expected) != nil || expected.ArtifactRetention == nil ||
		len(expected.Failures) != 1 || len(expected.Failures[0].Attachments) != 1 {
		t.Fatal("the published Playwright retention fixture did not complete")
	}
	actual := project.RetainPlaywrightArtifacts(t.Context(), report)
	if actual.ArtifactRetention == nil || len(actual.Failures[0].Attachments) != 1 {
		t.Fatal("the Go retention path lost the fixture attachment")
	}
	if actual.ArtifactRetention.Status != expected.ArtifactRetention.Status ||
		actual.ArtifactRetention.OmittedAttachments != expected.ArtifactRetention.OmittedAttachments ||
		actual.ArtifactRetention.Bytes != expected.ArtifactRetention.Bytes {
		t.Fatal("the Go and published retention receipts account for different evidence")
	}
	for _, result := range []PlaywrightRunReport{actual, expected} {
		path := result.Failures[0].Attachments[0].Path
		if filepath.Base(path) != "trace.zip" || filepath.Dir(path) != filepath.Join(result.ArtifactRetention.Directory, "0") {
			t.Fatal("the retained trace was outside the shared per-test layout")
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != "go-shared-trace" {
			t.Fatal("the retained trace did not contain the original bytes")
		}
	}
}

const publishedArtifactRetention = `
import { execFileSync } from 'node:child_process';
import { retainPlaywrightArtifacts } from './node_modules/@molecule/api-ai-tools/dist/report-attachment-retention.js';
const result = await retainPlaywrightArtifacts({
  async run(command) {
    return { exitCode: 0, stdout: execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', timeout: 10000 }) };
  },
}, JSON.parse(process.argv[1]));
process.stdout.write(JSON.stringify(result));
`
