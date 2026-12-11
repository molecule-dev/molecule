package aitools

import (
	"archive/zip"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPlaywrightTraceBoundsAndRedactsNetworkEvidence(t *testing.T) {
	project := traceProject(t)
	file, err := os.Create(filepath.Join(project.path, "go-trace.zip"))
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	entry, err := archive.Create("1-trace.network")
	if err != nil {
		t.Fatal(err)
	}
	const ordinary = `{"type":"resource-snapshot","snapshot":{"request":{"url":"https://go-app.example.test/api/list","method":"GET"},"response":{"status":200}}}`
	const refused = `{"type":"resource-snapshot","snapshot":{"_resourceType":"fetch","request":{"url":"https://go-app.example.test/api/token/go-path-value?secret=go-query-value","method":"POST","headers":[{"name":"Authorization","value":"Bearer go-header-value"},{"name":"Cookie","value":"session=go-cookie-value"}]},"response":{"status":401}}}`
	const pending = `{"type":"resource-snapshot","snapshot":{"request":{"url":"https://go-app.example.test/api/pending","method":"GET"},"response":{"status":-1,"_failureText":"net::ERR_ABORTED"}}}`
	const other = `{"type":"resource-snapshot","snapshot":{"request":{"url":"https://go-other.example.test/api/other","method":"POST"},"response":{"status":500}}}`
	if _, err := entry.Write([]byte(pending + "\n" + strings.Repeat(ordinary+"\n", 7) + other + "\n" + refused + "\n")); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	result, err := project.ReadPlaywrightTraceRequests(t.Context(), "go-trace.zip", "https://go-app.example.test")
	if err != nil || result.Partial || len(result.Requests) != maxTraceRequests || result.OmittedRequests != 3 {
		t.Fatal("the trace's same-origin request count changed")
	}
	first := result.Requests[0]
	if first.Status != 401 || first.Method != "POST" || first.Path != "/api/token/[REDACTED]" ||
		first.Type != "fetch" || first.Context != "1" || !first.SentAuthorization || !first.SentCookie || first.Authorization != "Bearer" {
		t.Fatal("the trace did not preserve the rejected request and credential presence")
	}
	if second := result.Requests[1]; second.Status != -1 || traceRequestFailed(second) {
		t.Fatal("the trace treated an aborted browser request as an observed failure")
	}
	encoded, err := json.Marshal(result)
	if err != nil || strings.Contains(string(encoded), "go-header-value") || strings.Contains(string(encoded), "go-cookie-value") ||
		strings.Contains(string(encoded), "go-path-value") || strings.Contains(string(encoded), "go-query-value") {
		t.Fatal("the returned trace data contains a fixture credential")
	}
}

func TestReadRealChromiumTraceRequests(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_GO_PLAYWRIGHT_TRACE")
	if fixture == "" {
		t.Skip("requires the repository's recorded Chromium trace fixture")
	}
	project := traceProject(t)
	data, err := os.ReadFile(fixture)
	if err != nil || os.WriteFile(filepath.Join(project.path, "trace.zip"), data, 0600) != nil {
		t.Fatal("could not open the recorded Chromium fixture")
	}
	result, err := project.ReadPlaywrightTraceRequests(t.Context(), "trace.zip", "http://127.0.0.1:5599")
	if err != nil || result.Partial || len(result.Requests) != 2 {
		t.Fatal("the saved Chromium trace did not produce its request evidence")
	}
	got := result.Requests[0]
	if got.Method != "POST" || got.Path != "/api/articles/x/favorite" || got.Status != 401 ||
		got.Type != "fetch" || got.StartedAt == nil || !traceRequestFailed(got) {
		t.Fatal("the Chromium trace's failed request changed")
	}
}

func traceProject(t *testing.T) *Project {
	t.Helper()
	project, err := OpenProject(t.TempDir(), ProjectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = project.Close() })
	return project
}
