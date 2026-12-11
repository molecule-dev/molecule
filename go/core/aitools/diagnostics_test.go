package aitools

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestSystemPromptAndDiscoverSkills(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	backend := CreateLocalBackend(root)

	skillA := filepath.Join(root, ".agents", "skills", "deploy-check", "SKILL.md")
	skillC := filepath.Join(root, ".claude", "skills", "audit", "SKILL.md")
	_ = backend.WriteFile(ctx, skillA, "---\nname: deploy-check\ndescription: Verify deploys\n---\n# Body\n")
	_ = backend.WriteFile(ctx, skillC, "---\ndescription: Security audit\n---\n# Audit\n")

	skills, err := DiscoverSkills(ctx, backend)
	if err != nil || len(skills) != 2 {
		t.Fatalf("expected 2 skills, got (%+v, %v)", skills, err)
	}
	if skills[0].Name != "deploy-check" || skills[0].Description != "Verify deploys" {
		t.Fatalf("unexpected first skill: %+v", skills[0])
	}
	if skills[1].Name != "audit" || skills[1].Description != "Security audit" {
		t.Fatalf("unexpected second skill: %+v", skills[1])
	}

	prompt := BuildAgentPrompt(PromptContext{
		AgentName:        "TestAgent",
		ProjectRoot:      "/workspace",
		Tools:            []string{"read_file", "edit_file"},
		ProjectDocs:      "# Docs\nFollow rules.",
		Skills:           []string{"Extra guidance"},
		DiscoveredSkills: []SkillEntry{{Name: "deploy-check", Description: "Verify deploys", Path: ".agents/skills/deploy-check/SKILL.md"}},
		CustomSections:   []string{"## Custom\nHello"},
	})
	for _, want := range []string{"TestAgent", "/workspace", "read_file", "Follow rules.", "deploy-check", "Extra guidance", "## Custom"} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("prompt missing %q:\n%s", want, prompt)
		}
	}
}

func TestGuardsAndDeferredToolCatalog(t *testing.T) {
	ctx := context.Background()
	schema := NormalizableSchema{
		Name: "exec_command",
		Parameters: &NormalizableSchemaParams{
			Type: "object",
			Properties: map[string]NormalizableSchemaProperty{
				"command": {Type: "string"},
				"cwd":     {Type: "string"},
			},
			Required: []string{"command"},
		},
	}

	norm := NormalizeToolInputMap(schema, map[string]any{"cmd": "echo hi"})
	if norm.Input["command"] != "echo hi" || len(norm.Missing) != 0 || len(norm.Aliased) != 1 {
		t.Fatalf("unexpected NormalizeToolInputMap: %+v", norm)
	}

	guarded := GuardToolExecute(schema, func(_ context.Context, input map[string]any) (any, error) {
		if input["command"] == "bad-input" {
			return nil, NewToolInputError("verbatim refusal")
		}
		if input["command"] == "secret-boom" {
			synthetic := "sk-" + "proj-" + strings.Repeat("1234567890", 3)
			return nil, errors.New("boom OPENAI_API_KEY=" + synthetic)
		}
		return map[string]any{"ran": input["command"]}, nil
	})

	// Alias works
	res, err := guarded(ctx, map[string]any{"cmd": "ls"})
	if err != nil {
		t.Fatalf("guarded returned err: %v", err)
	}
	if m, _ := res.(map[string]any); m["ran"] != "ls" {
		t.Fatalf("unexpected alias result: %+v", res)
	}

	// ToolInputError passes through verbatim
	res, _ = guarded(ctx, map[string]any{"command": "bad-input"})
	if m, _ := res.(map[string]any); m["error"] != "verbatim refusal" {
		t.Fatalf("expected verbatim ToolInputError, got %+v", res)
	}

	// Generic error redacts secrets
	res, _ = guarded(ctx, map[string]any{"command": "secret-boom"})
	if m, _ := res.(map[string]any); strings.Contains(m["error"].(string), "sk-proj-") {
		t.Fatalf("expected secret redacted in guarded error, got %+v", m["error"])
	}

	// GuardAITool wraps ai.Tool cleanly
	rawTool := ai.Tool{
		Name:   "echo_tool",
		Schema: json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}`),
		Execute: func(_ context.Context, raw json.RawMessage) (json.RawMessage, error) {
			var in map[string]any
			_ = json.Unmarshal(raw, &in)
			if in["command"] == nil {
				return nil, errors.New("missing")
			}
			return json.Marshal(map[string]any{"ok": in["command"]})
		},
	}
	gt := GuardAITool(rawTool)
	out, err := gt.Execute(ctx, json.RawMessage(`{"cmd":"hello"}`))
	if err != nil || !strings.Contains(string(out), `"hello"`) {
		t.Fatalf("GuardAITool alias failed: (%s, %v)", string(out), err)
	}
	outMiss, err := gt.Execute(ctx, json.RawMessage(`{}`))
	if err != nil || !strings.Contains(string(outMiss), `\"command\"`) {
		t.Fatalf("GuardAITool missing param failed: (%s, %v)", string(outMiss), err)
	}

	// CreateDeferredToolCatalog
	var persisted []string
	all := []ai.Tool{
		{Name: "read_file", Description: "Read a file"},
		{Name: "write_file", Description: "Write a file"},
		{Name: "save_plan", Description: "Save a plan"},
	}
	cat := CreateDeferredToolCatalog(DeferredToolCatalogOptions{
		Available:    func() []ai.Tool { return all },
		InitialNames: map[string]bool{"read_file": true},
		OnLoad:       func(names []string) { persisted = names },
	})
	selected := cat.Select()
	if len(selected) != 2 { // read_file + load_tools
		t.Fatalf("expected 2 initial tools (read_file + load_tools), got %d", len(selected))
	}
	loader := cat.Loader()
	// Requesting an unavailable tool fails atomically and loads nothing.
	badLoadOut, err := loader.Execute(ctx, json.RawMessage(`{"names":["save_plan","nonexistent"]}`))
	if err != nil || !strings.Contains(string(badLoadOut), `"error"`) || !strings.Contains(string(badLoadOut), "nonexistent") {
		t.Fatalf("expected atomic refusal on unavailable tool: (%s, %v)", string(badLoadOut), err)
	}
	if len(persisted) != 0 {
		t.Fatalf("expected nothing persisted on failed load, got %+v", persisted)
	}
	// Loading permitted tool succeeds and persists via OnLoad.
	loadOut, err := loader.Execute(ctx, json.RawMessage(`{"names":["save_plan"]}`))
	if err != nil {
		t.Fatalf("loader.Execute error: %v", err)
	}
	if !strings.Contains(string(loadOut), `"save_plan"`) {
		t.Fatalf("unexpected loader output: %s", string(loadOut))
	}
	if len(persisted) != 1 || persisted[0] != "save_plan" {
		t.Fatalf("expected persisted [save_plan], got %+v", persisted)
	}
	if len(cat.Select()) != 3 { // read_file + save_plan + load_tools (write_file still deferred)
		t.Fatalf("expected 3 selected tools after loading save_plan, got %d", len(cat.Select()))
	}
}

func TestPlaywrightFeedbackEngine(t *testing.T) {
	ctx := context.Background()

	// Serial group expansion & joining helpers
	expanded := WithSerialGroups([]string{"t2"}, [][]string{{"t1", "t2"}, {"t3", "t4"}})
	if len(expanded) != 2 || expanded[0] != "t1" || expanded[1] != "t2" {
		t.Fatalf("WithSerialGroups = %+v", expanded)
	}
	joined := JoinSerialGroups([][]string{{"t1", "t2"}}, [][]string{{"t2", "t3"}})
	if len(joined) != 1 || len(joined[0]) != 3 {
		t.Fatalf("JoinSerialGroups = %+v", joined)
	}

	if repSrc := FeedbackReporterSource(); !strings.Contains(repSrc, "onTestEnd") {
		t.Fatalf("FeedbackReporterSource missing onTestEnd")
	}
	if procSrc := FeedbackProcessSource(FeedbackProcessOptions{
		Command:   "npx playwright test",
		Cwd:       "/workspace/e2e",
		Root:      "/workspace",
		Directory: "/tmp/fb",
	}); !strings.Contains(procSrc, "/workspace") {
		t.Fatalf("FeedbackProcessSource missing project root")
	}
	if !IsPlaywrightFeedbackSource("app/src/App.tsx") || IsPlaywrightFeedbackSource("app/public/logo.png") {
		t.Fatalf("IsPlaywrightFeedbackSource mismatch")
	}

	// Native outcomes & failure parsing (FeedbackReporter JSONL shape)
	nativeOut := strings.Join([]string{
		`{"selected":["t1","t2"],"serial":[["t1","t2"]]}`,
		`{"id":"t1","passed":true,"startedAfterMs":10}`,
		`{"id":"t2","spec":"e2e/auth.spec.ts","line":12,"error":"expected 200","locator":"button[type=submit]","startedAfterMs":50}`,
	}, "\n") + "\n"
	outcomes := ParseNativeTestOutcomes(nativeOut)
	if len(outcomes.Passed) != 1 || len(outcomes.Failed) != 1 || len(outcomes.Serial) != 1 {
		t.Fatalf("ParseNativeTestOutcomes = %+v", outcomes)
	}
	fails := NativeFeedbackFailures(nativeOut, []string{"app/src/auth.ts"})
	if len(fails) != 1 || fails[0].TestID != "t2" || fails[0].Error != "expected 200" {
		t.Fatalf("NativeFeedbackFailures = %+v", fails)
	}

	// SelectFeedbackSpecs preserves order & attaches changed paths
	project := FeedbackProject{
		Root: "/workspace",
		Specs: []FeedbackSpec{
			{FeedbackSource: FeedbackSource{Path: "/workspace/e2e/auth.spec.ts"}, Command: "npx playwright test e2e/auth.spec.ts", Cwd: "/workspace"},
			{FeedbackSource: FeedbackSource{Path: "/workspace/e2e/home.spec.ts"}, Command: "npx playwright test e2e/home.spec.ts", Cwd: "/workspace"},
		},
	}
	selected := SelectFeedbackSpecs(project, []string{"app/src/auth.ts"})
	if len(selected) != 2 || len(selected[0].SourceFiles) != 1 {
		t.Fatalf("SelectFeedbackSpecs = %+v", selected)
	}

	// CreatePlaywrightFeedback lifecycle: check -> fail -> fix -> failedOnly -> reuse pass
	runCount := 0
	failAuth := true
	fb := CreatePlaywrightFeedback(PlaywrightFeedbackOptions{
		Load: func(context.Context) (FeedbackProject, error) {
			return project, nil
		},
		Run: func(_ context.Context, spec FeedbackSpec, _ []string, rev int, _ func(PlaywrightFeedbackResult), _ string) (PlaywrightFeedbackResult, error) {
			runCount++
			if strings.HasSuffix(spec.Path, "auth.spec.ts") && failAuth {
				return PlaywrightFeedbackResult{
					Spec:     spec.Path,
					Revision: rev,
					Status:   "failed",
					Failures: []PlaywrightFeedbackFailure{{
						Spec:   spec.Path,
						Line:   12,
						Error:  "expected 200",
						TestID: "t2",
					}},
					LastRun: `{"status":"failed","failedTests":["t2"]}`,
				}, nil
			}
			return PlaywrightFeedbackResult{Spec: spec.Path, Revision: rev, Status: "passed"}, nil
		},
	})
	defer func() { _ = fb.Close() }()

	// Initial check stops at first failure (auth.spec.ts)
	res1, err := fb.Check(ctx, nil)
	if err != nil {
		t.Fatalf("fb.Check 1 error: %v", err)
	}
	if len(res1) != 1 || res1[0].Status != "failed" {
		t.Fatalf("expected first check to stop on auth.spec.ts failure: %+v", res1)
	}
	if failing := fb.FailingSpecs(); len(failing) != 1 || !strings.HasSuffix(failing[0], "auth.spec.ts") {
		t.Fatalf("expected auth.spec.ts in FailingSpecs, got %+v", failing)
	}

	// Fix app source -> bump revision -> failedOnly re-runs only auth.spec.ts and passes
	failAuth = false
	fb.Changed([]string{"app/src/auth.ts"})
	res2, err := fb.Check(ctx, &PlaywrightFeedbackCheckOptions{FailedOnly: true})
	if err != nil {
		t.Fatalf("fb.Check 2 error: %v", err)
	}
	if len(res2) != 1 || res2[0].Status != "passed" || len(fb.FailingSpecs()) != 0 {
		t.Fatalf("expected failedOnly check to pass and clear failing specs: %+v (failing=%+v)", res2, fb.FailingSpecs())
	}

	// Full check reuses auth.spec.ts pass at same revision and only runs home.spec.ts
	before := runCount
	res3, err := fb.Check(ctx, nil)
	if err != nil {
		t.Fatalf("fb.Check 3 error: %v", err)
	}
	if len(res3) == 0 || runCount-before != 1 {
		t.Fatalf("expected full check to reuse auth.spec.ts and run 1 remaining spec (ran %d): %+v", runCount-before, res3)
	}

	// ReadFeedbackSources reads real temp dir
	tmp := t.TempDir()
	local := CreateLocalBackend(tmp)
	_ = local.WriteFile(ctx, filepath.Join(tmp, "app", "src", "App.tsx"), "export function App() { return null }\n")
	loaded, err := ReadFeedbackSources(ctx, local, []string{"app/src"}, nil)
	if err != nil || len(loaded) != 1 {
		t.Fatalf("ReadFeedbackSources = (%+v, %v)", loaded, err)
	}
}

func TestTraceArtifactsFullSuite(t *testing.T) {
	ctx := context.Background()

	// 1. Verify TraceArtifactsScript is valid JS and parses a real synthetic trace.zip when node is available.
	script := TraceArtifactsScript()
	if !strings.Contains(script, "const MAX_TRACES = 12") || !strings.Contains(script, "zipEntries") {
		t.Fatalf("TraceArtifactsScript missing expected constants/functions")
	}
	if nodeBin, err := exec.LookPath("node"); err == nil {
		tmp := t.TempDir()
		scriptPath := filepath.Join(tmp, "read-traces.cjs")
		_ = os.WriteFile(scriptPath, []byte(script), 0o600)

		// Build a real Playwright-shaped trace.zip using archive/zip.
		zipDir := filepath.Join(tmp, "test-results", "fav-test")
		_ = os.MkdirAll(zipDir, 0o755)
		zipFile, err := os.Create(filepath.Join(zipDir, "trace.zip"))
		if err != nil {
			t.Fatal(err)
		}
		zw := zip.NewWriter(zipFile)
		writeZip := func(name, body string) {
			w, wErr := zw.Create(name)
			if wErr != nil {
				t.Fatal(wErr)
			}
			_, _ = w.Write([]byte(body))
		}
		writeZip("test.trace", `{"type":"before","callId":"step1","startTime":1000,"stack":[{"file":"/workspace/e2e/fav.spec.ts","line":42}]}`+"\n"+
			`{"type":"after","callId":"step1","endTime":2000,"error":{"message":"Timed out waiting for button"}}`+"\n")
		writeZip("trace.trace", `{"type":"before","callId":"c1","class":"Locator","method":"click","startTime":1050,"stepId":"step1"}`+"\n"+
			`{"type":"after","callId":"c1","endTime":1100}`+"\n"+
			`{"type":"frame-snapshot","snapshot":{"callId":"c1","pageId":"p1","frameId":"f1","isMainFrame":true,"frameUrl":"http://localhost:4173/articles/demo","timestamp":1040,"html":["DIV",{}]}}`+"\n"+
			`{"type":"console","messageType":"error","text":"Uncaught TypeError: boom"}`+"\n")
		writeZip("trace.network", `{"type":"resource-snapshot","snapshot":{"_resourceType":"document","_monotonicTime":900,"pageref":"p1","request":{"method":"GET","url":"http://localhost:4173/articles/demo","headers":[]},"response":{"status":200}}}`+"\n"+
			`{"type":"resource-snapshot","snapshot":{"_resourceType":"fetch","_monotonicTime":1060,"pageref":"p1","request":{"method":"POST","url":"http://localhost:4173/api/articles/demo/favorite","headers":[],"postData":{"text":"{\"data\":{\"slug\":\"demo\"}}"}},"response":{"status":422,"content":{"text":"{\"errors\":{\"body\":[\"invalid\"]}}"}}}}`+"\n")
		_ = zw.Close()
		_ = zipFile.Close()

		cmd := exec.CommandContext(ctx, nodeBin, scriptPath, tmp)
		outBytes, runErr := cmd.CombinedOutput()
		if runErr != nil {
			t.Fatalf("running TraceArtifactsScript failed: %v\noutput: %s", runErr, string(outBytes))
		}
		parsed := ParseTraceArtifacts(string(outBytes))
		if len(parsed) != 1 {
			t.Fatalf("expected 1 parsed trace from synthetic zip, got %d (raw: %s)", len(parsed), string(outBytes))
		}
		if parsed[0].Spec != "e2e/fav.spec.ts" || parsed[0].Line != 42 {
			t.Fatalf("unexpected spec/line: %+v", parsed[0])
		}
		note := FailureTraceNote(parsed, "http://localhost:4173", nil, []string{"/api"}, nil)
		if !strings.Contains(note, "POST /api/articles/demo/favorite") || !strings.Contains(note, "wrapped in `data`") {
			t.Fatalf("unexpected FailureTraceNote from real zip: %s", note)
		}
	}

	// 2. Request classification helpers
	if !IsStaticAssetRequest(TraceRequest{Method: "GET", Path: "/sw.js", Status: 404}) {
		t.Fatalf("/sw.js should be static asset")
	}
	if IsStaticAssetRequest(TraceRequest{Method: "GET", Path: "/", Type: "document", Status: 200}) {
		t.Fatalf("document should not be static asset")
	}
	if FailedRequest(TraceRequest{Method: "GET", Path: "/sw.js", Status: 404}) {
		t.Fatalf("404 on /sw.js must not be treated as failed request")
	}
	if !FailedRequest(TraceRequest{Method: "POST", Path: "/api/users", Status: 500}) {
		t.Fatalf("500 on /api/users must be failed")
	}
	if !UnansweredRequest(TraceRequest{Method: "GET", Path: "/api/tags", Status: -1}) {
		t.Fatalf("status -1 without failure must be unanswered")
	}
	if !StalledDocumentSubresource(TraceRequest{Method: "GET", Path: "/assets/app.css", Type: "stylesheet", Status: -1}) {
		t.Fatalf("pending stylesheet should be stalledDocumentSubresource")
	}
	if !IsCredentialExchangePath("/api/users/login", nil) || IsCredentialExchangePath("/api/articles", nil) {
		t.Fatalf("IsCredentialExchangePath mismatch")
	}
	if !IsCredentialExchangePath("/api/custom-signin", []string{"/custom-signin"}) {
		t.Fatalf("IsCredentialExchangePath custom auth endpoint mismatch")
	}

	// 3. HiddenBoxNote & CountMismatchSentence & CountMismatchNote
	hb := HiddenBoxNote([]TraceArtifact{{
		HiddenBox: &TraceHiddenBox{
			Locator: "a.navbar-brand",
			Tag:     "a",
			Image:   &TraceHiddenBoxImage{Src: "/logo.svg", Height: "26"},
		},
	}})
	if !strings.Contains(hb, "an image with no CSS size") {
		t.Fatalf("unexpected HiddenBoxNote: %q", hb)
	}
	total := 4
	cm := TraceCountMismatch{
		Locator:      "locator('.card .card-block')",
		Expected:     3,
		Received:     4,
		Source:       "locator-count",
		MatchedTotal: &total,
		MatchedFrom:  "selector-replay",
		Matched:      []TraceCountMatch{{Tag: "div", Classes: "card-block", Path: "form.comment-form", InForm: true}},
	}
	if s := CountMismatchSentence(cm); !strings.Contains(s, "inside a form") || !strings.Contains(s, "4 matched where 3 were expected") {
		t.Fatalf("unexpected CountMismatchSentence: %q", s)
	}
	if n := CountMismatchNote([]TraceArtifact{{CountMismatch: &cm}}); !strings.Contains(n, "COUNT over a locator") {
		t.Fatalf("unexpected CountMismatchNote: %q", n)
	}

	// 4. FailureTraceNote branches: timeoutTiming, render loop, readContradiction, formReset, missingText, auth refusal
	t100 := 100.0
	t200 := 200.0
	noteTimeout := FailureTraceNote([]TraceArtifact{{
		Spec: "e2e/slow.spec.ts",
		Line: 10,
		TimeoutTiming: &TraceTimeoutTiming{
			BudgetMS:       15000,
			ResponseWaitMS: 11000,
			Slowest:        []TraceTimeoutTimingSlowest{{Method: "GET", Path: "/api/articles", Status: 200, WaitMS: 4500, TotalMS: 4600}},
		},
	}}, "https://demo.apps.mlcl.dev", nil, nil, nil)
	if !strings.Contains(noteTimeout, "whole-test timeout") || !strings.Contains(noteTimeout, "GET /api/articles") {
		t.Fatalf("unexpected timeoutTiming note: %q", noteTimeout)
	}

	noteComplex := FailureTraceNote([]TraceArtifact{{
		Spec: "e2e/settings.spec.ts",
		Line: 25,
		Actions: []TraceAction{{
			API:      "Locator.fill",
			Start:    t100,
			Selector: `textarea[name="bio"]`,
			Value:    "new bio",
		}},
		Requests: []TraceRequest{
			{Method: "POST", Path: "/api/users/login", Status: 200, StartedAt: &t100},
			{Method: "PUT", Path: "/api/user", Status: 401, Sent: `{"user":{"bio":""}}`, StartedAt: &t200},
		},
		Repeated: []TraceRequestRepeat{{Method: "GET", Path: "/api/articles/demo", Count: 50}},
		ReadContradiction: &TraceReadContradiction{
			Field:      "following",
			WriteValue: true,
			ReadValue:  false,
			Write:      TraceRequest{Method: "POST", Path: "/api/profiles/alice/follow", Status: 200},
			Read:       TraceRequest{Method: "GET", Path: "/api/profiles/alice", Status: 200},
		},
		MissingText: &TraceMissingText{Text: "trending", Method: "GET", Path: "/api/tags", Dropped: true},
	}}, "http://localhost:4173", nil, []string{"/api"}, &TraceRunReport{
		CallSites: []TraceCallSite{{Method: "GET", Path: "/api/articles/:slug", File: "app/src/Editor.tsx"}},
	})
	for _, want := range []string{"render loop", "app/src/Editor.tsx", "`following`: true", `sent "bio": ""`, `returned "trending"`, "setAuthTokenSource"} {
		if !strings.Contains(noteComplex, want) {
			t.Fatalf("expected FailureTraceNote to contain %q, got:\n%s", want, noteComplex)
		}
	}

	// 5. SuiteRecordsTraces, NamesNoRetries, DiagnosisTraceCommand
	if !SuiteRecordsTraces("export default { use: { trace: 'retain-on-failure' } }") {
		t.Fatalf("SuiteRecordsTraces should be true for retain-on-failure")
	}
	if SuiteRecordsTraces("// trace: 'on'\nexport default { use: { trace: 'on-first-retry' } }") {
		t.Fatalf("SuiteRecordsTraces should ignore commented trace: 'on' and return false for on-first-retry")
	}
	if !NamesNoRetries("npx playwright test --retries=0 e2e/a.spec.ts") {
		t.Fatalf("NamesNoRetries should be true")
	}
	rewrite := DiagnosisTraceCommand(ctx, DiagnosisTraceArgs{
		Command: "npx playwright test e2e/auth.spec.ts 2>&1 | tail -30",
		Cwd:     "/workspace",
		ReadFile: func(_ context.Context, p string) (string, error) {
			if p == "/workspace/playwright.config.ts" {
				return "import base from './base.config.ts'\nexport default { ...base }\n", nil
			}
			if p == "/workspace/base.config.ts" {
				return "export default { use: { trace: 'on-first-retry' } }\n", nil
			}
			return "", os.ErrNotExist
		},
	})
	if !strings.Contains(rewrite.Command, "e2e/auth.spec.ts "+DiagnosisTraceFlag+" 2>&1 | tail -30") || rewrite.Change == "" {
		t.Fatalf("unexpected DiagnosisTraceCommand rewrite: %+v", rewrite)
	}
	// Deployed proof run without --retries=0 is left untouched.
	deployed := DiagnosisTraceCommand(ctx, DiagnosisTraceArgs{
		Command: "BASE_URL=https://app.example.com npx playwright test",
		Cwd:     "/workspace",
	})
	if deployed.Change != "" || deployed.Command != "BASE_URL=https://app.example.com npx playwright test" {
		t.Fatalf("deployed proof run should not be rewritten: %+v", deployed)
	}
}
