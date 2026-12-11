package aitools

import (
	"context"
	"regexp"
	"strings"
	"testing"
)

func TestCommandPositionAnalyzers(t *testing.T) {
	if s, ok := DurationSeconds("90s"); !ok || s != 90 {
		t.Fatalf("DurationSeconds(90s) = (%v, %v)", s, ok)
	}
	if s, ok := DurationSeconds("2m"); !ok || s != 120 {
		t.Fatalf("DurationSeconds(2m) = (%v, %v)", s, ok)
	}
	if s, ok := DurationSeconds("0.5h"); !ok || s != 1800 {
		t.Fatalf("DurationSeconds(0.5h) = (%v, %v)", s, ok)
	}
	if _, ok := DurationSeconds("bad"); ok {
		t.Fatalf("expected false for invalid duration")
	}

	if !EndsInBackground("npm run dev &") {
		t.Fatalf("expected EndsInBackground true for trailing &")
	}
	if EndsInBackground("npm run dev && echo ok") {
		t.Fatalf("expected EndsInBackground false for &&")
	}

	segs := CommandSegments("FOO=1 timeout 120 npx playwright test e2e/auth.spec.ts | tail -40")
	if len(segs) != 2 {
		t.Fatalf("expected 2 segments, got %d: %+v", len(segs), segs)
	}
	if segs[0].Program != "playwright" || segs[0].TimeoutSeconds == nil || *segs[0].TimeoutSeconds != 120 {
		t.Fatalf("unexpected first segment: %+v", segs[0])
	}
	if segs[1].Program != "tail" {
		t.Fatalf("unexpected second segment: %+v", segs[1])
	}

	if subs := CommandSubstitutions("echo $(cat /tmp/a) `uname -a`"); len(subs) != 2 {
		t.Fatalf("expected 2 substitutions, got %+v", subs)
	}
	execs := ExecutedCommands("echo $(grep foo bar)")
	foundGrep := false
	for _, e := range execs {
		if e.Program == "grep" {
			foundGrep = true
		}
	}
	if !foundGrep {
		t.Fatalf("expected ExecutedCommands to include nested grep: %+v", execs)
	}

	if b := CommandTimeoutSeconds("timeout 45 npx playwright test"); b == nil || *b != 45 {
		t.Fatalf("CommandTimeoutSeconds = %v", b)
	}
	rewritten, lifted := WithoutTimeoutWrapper("timeout -k 5 180 npx playwright test e2e/a.spec.ts", func(seg CommandSegment) bool {
		return seg.Program == "playwright"
	})
	if lifted == nil || *lifted != 180 || strings.Contains(rewritten, "timeout") || !strings.Contains(rewritten, "npx playwright test") {
		t.Fatalf("WithoutTimeoutWrapper = (%q, %v)", rewritten, lifted)
	}

	if !RunsInCommandPosition("cd app && npm test", regexp.MustCompile(`^npm\b`)) {
		t.Fatalf("expected npm in command position")
	}
	if RunsInCommandPosition("echo 'npm test'", regexp.MustCompile(`^npm\b`)) {
		t.Fatalf("echo arg should not be in command position")
	}

	// StatementArgumentEnd stops before trailing redirection or group closer.
	cmd := "(npx playwright test e2e/a.spec.ts 2>&1) | tail -20"
	located := LocatedCommandSegments(cmd)
	var pwSeg *LocatedCommandSegment
	for i := range located {
		if located[i].Segment != nil && located[i].Segment.Program == "playwright" {
			pwSeg = &located[i]
			break
		}
	}
	if pwSeg == nil || pwSeg.Start == nil || pwSeg.End == nil {
		t.Fatalf("could not locate playwright segment: %+v", located)
	}
	endAt, ok := StatementArgumentEnd(cmd, *pwSeg.Start, *pwSeg.End)
	if !ok || !strings.HasSuffix(cmd[:endAt], "e2e/a.spec.ts") {
		t.Fatalf("StatementArgumentEnd = (%d, %v), prefix=%q", endAt, ok, cmd[:endAt])
	}
}

func TestOutputFilterAndSafety(t *testing.T) {
	if !IsOutputOnlyFilter(CommandSegment{Program: "tail", Args: []string{"-n", "40"}}) {
		t.Fatalf("tail -n 40 should be output-only")
	}
	if IsOutputOnlyFilter(CommandSegment{Program: "sed", Args: []string{"-i", "s/a/b/"}}) {
		t.Fatalf("sed -i must NOT be output-only")
	}
	if IsOutputOnlyFilter(CommandSegment{Program: "awk", Args: []string{"{ system(\"rm x\") }"}}) {
		t.Fatalf("awk system() must NOT be output-only")
	}
	if IsOutputOnlyFilter(CommandSegment{Program: "grep", Args: []string{"foo", ">", "out.txt"}}) {
		t.Fatalf("redirected grep must NOT be output-only")
	}
	if IsOutputOnlyFilter(CommandSegment{Program: "tail", Args: []string{"$(echo -40)"}}) {
		t.Fatalf("command substitution arg must NOT be output-only")
	}
	if IsOutputOnlyFilter(CommandSegment{Program: "tee", Args: []string{"/tmp/a.log"}}) {
		t.Fatalf("tee must NOT be output-only")
	}

	filter := OutputFilterAfterRunner("npx playwright test e2e/a.spec.ts 2>&1 | tail -50", func(seg CommandSegment) bool {
		return seg.Program == "playwright"
	})
	if filter == nil || filter.Stage != "tail -50" || strings.Contains(filter.Command, "tail") {
		t.Fatalf("expected removable output filter, got %+v", filter)
	}
	kept := OutputFilterAfterRunner("npx playwright test e2e/a.spec.ts 2>&1 | tee /tmp/out.log", func(seg CommandSegment) bool {
		return seg.Program == "playwright"
	})
	if kept != nil {
		t.Fatalf("expected tee pipeline to be preserved, got %+v", kept)
	}
}

func TestServerCommandAndBrowserProbe(t *testing.T) {
	ctx := context.Background()
	if !IsBackgrounded("npm run dev &") || IsBackgrounded("npm run dev") {
		t.Fatalf("IsBackgrounded mismatch")
	}
	if !MatchesServerProgram("vite preview --port 4173") || MatchesServerProgram("vite build") {
		t.Fatalf("MatchesServerProgram mismatch")
	}
	if !StartsServerProgram("cd app && npx vite --port 5173") {
		t.Fatalf("expected StartsServerProgram true")
	}

	srv := ForegroundServerCommand(ctx, "cd app && npx vite preview --port 4173", nil)
	if srv == nil || srv.Program != "vite" {
		t.Fatalf("expected ForegroundServerCommand hit, got %+v", srv)
	}
	refusal := ServerCommandRefusal(*srv, 290)
	if !strings.Contains(refusal, "run_in_background") || !strings.Contains(refusal, "290") {
		t.Fatalf("unexpected ServerCommandRefusal: %q", refusal)
	}

	// Script launching server in foreground is caught via readScript.
	srvScript := ForegroundServerCommand(ctx, "npx tsx /tmp/probe.mts | tail -20", func(_ context.Context, p string) (string, error) {
		if p == "/tmp/probe.mts" {
			return "import { createServer } from 'http'\nconst server = createServer()\nserver.listen(4000)\n", nil
		}
		return "", nil
	})
	if srvScript == nil || srvScript.Program == "" {
		t.Fatalf("expected ForegroundServerCommand script hit, got %+v", srvScript)
	}

	// Browser probe leak detection
	leakedSrc := "import { chromium } from 'playwright'\nconst browser = await chromium.launch()\nconst page = await browser.newPage()\nawait page.goto('http://localhost:4173')\n"
	leak := StandaloneBrowserLeak(leakedSrc)
	if leak == nil || leak.Variable != "browser" {
		t.Fatalf("expected browser leak, got %+v", leak)
	}
	closedSrc := leakedSrc + "await browser.close()\n"
	if StandaloneBrowserLeak(closedSrc) != nil {
		t.Fatalf("expected closed browser not to report a leak")
	}
	probe := ForegroundBrowserProbeCommand(ctx, "node /tmp/check.mjs", func(_ context.Context, p string) (string, error) {
		return leakedSrc, nil
	})
	if probe == nil || probe.Variable != "browser" {
		t.Fatalf("expected ForegroundBrowserProbeCommand hit, got %+v", probe)
	}
	if !strings.Contains(BrowserProbeRefusal(*probe, 290, true), "close()") {
		t.Fatalf("unexpected BrowserProbeRefusal")
	}
	if !strings.Contains(BrowserProbeOverBudgetAdvice(*probe), "browser") {
		t.Fatalf("unexpected BrowserProbeOverBudgetAdvice")
	}
}

func TestInlineScriptPipelineNoteExclusionsAndSourceCode(t *testing.T) {
	if interp := InlineLocalScriptCommand("python3 -c 'import re; print(re.findall(r\"(a+)+\", open(\"x\").read()))'"); interp != "python3" {
		t.Fatalf("expected python3 inline script, got %q", interp)
	}
	if interp := InlineLocalScriptCommand("node -e 'fetch(\"http://localhost:4000\")'"); interp != "" {
		t.Fatalf("networked inline script should not match local-only rule, got %q", interp)
	}
	if !strings.Contains(InlineScriptRunawaySentence("python3", 30), "python3") {
		t.Fatalf("unexpected InlineScriptRunawaySentence")
	}

	note := PipelineExitCodeNote("npx tsc --noEmit 2>&1 | head -20", 0, "src/index.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.")
	if note == "" || !strings.Contains(note, "head") {
		t.Fatalf("expected PipelineExitCodeNote naming head, got %q", note)
	}
	if clean := PipelineExitCodeNote("npx tsc --noEmit", 0, ""); clean != "" {
		t.Fatalf("expected empty note without pipeline, got %q", clean)
	}

	pat, ok := RequestExclusionPattern([]string{"test"}, []string{"shows theme toggle", "renders footer"})
	if !ok || !strings.Contains(pat, "shows theme toggle") {
		t.Fatalf("RequestExclusionPattern = (%q, %v)", pat, ok)
	}
	scoped, scopeNote := RequestScopedCommand("npx playwright test e2e/a.spec.ts", []string{"shows theme toggle"}, ShellQuote)
	if !strings.Contains(scoped, "--grep-invert") || scopeNote == "" {
		t.Fatalf("RequestScopedCommand = (%q, %q)", scoped, scopeNote)
	}

	// Source code masking keeps static module specifiers and preserves offsets/newlines.
	src := "// comment with 'fake'\nimport base from './base.config.ts'\nconst s = 'trace: \"on\"'\nexport default { ...base }\n"
	masked := CodeWithModuleSpecifiers(src)
	if len([]rune(masked)) != len([]rune(src)) {
		t.Fatalf("CodeWithModuleSpecifiers changed rune length: %d vs %d", len([]rune(masked)), len([]rune(src)))
	}
	if !strings.Contains(masked, "'./base.config.ts'") {
		t.Fatalf("expected module specifier preserved: %q", masked)
	}
	if strings.Contains(masked, "trace:") {
		t.Fatalf("expected string literal masked out: %q", masked)
	}
}

func TestSuiteOverlapAndUtilities(t *testing.T) {
	if got := WithoutHeredocs("cat <<EOF\nplaywright test\nEOF\necho ok"); strings.Contains(got, "playwright test") || !strings.Contains(got, "echo ok") {
		t.Fatalf("WithoutHeredocs failed: %q", got)
	}
	if target := SuiteCommandTarget("BASE_URL=https://app.example.com npx playwright test"); target != "app.example.com" {
		t.Fatalf("SuiteCommandTarget = %q, want app.example.com", target)
	}
	if target := SuiteCommandTarget("npx playwright test"); target != "local" {
		t.Fatalf("SuiteCommandTarget local = %q", target)
	}
	if !NamesSuiteConfig("npx playwright test -c custom.config.ts") {
		t.Fatalf("expected NamesSuiteConfig true")
	}
	if withCfg := WithSuiteConfig("npx playwright test e2e/a.spec.ts", "pw.config.ts"); !strings.Contains(withCfg, "--config 'pw.config.ts'") {
		t.Fatalf("WithSuiteConfig = %q", withCfg)
	}
	if withEnv := WithRunEnv("npx playwright test", []RunEnvSetting{{Name: "TEST_MODE", Value: "fullstack"}}); !strings.Contains(withEnv, "TEST_MODE=fullstack") {
		t.Fatalf("WithRunEnv = %q", withEnv)
	}
	if dir := SuiteRunDirectory("cd /workspace/e2e && npx playwright test", "/workspace"); dir != "/workspace/e2e" {
		t.Fatalf("SuiteRunDirectory = %q", dir)
	}
	if !IsDiagnosisRun("npx playwright test e2e/auth.spec.ts", nil) {
		t.Fatalf("expected narrowed playwright run to be diagnosis")
	}
	if IsDiagnosisRun("npx playwright test", nil) {
		t.Fatalf("expected full playwright run NOT to be diagnosis")
	}
	proofCtx := WithPlatformProof(context.Background())
	if !IsPlatformProofLaunch(proofCtx) || IsPlatformProofLaunch(context.Background()) {
		t.Fatalf("WithPlatformProof/IsPlatformProofLaunch mismatch")
	}
	inWay := FirstSuiteRunInTheWay("local", []SuiteRunInFlight{{RunsSuite: true, Target: "local"}})
	if inWay == nil || inWay.Target != "local" {
		t.Fatalf("FirstSuiteRunInTheWay = %+v", inWay)
	}

	// Secret redaction & code-safe redaction
	secret := "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop"
	if red := RedactSecrets(secret); strings.Contains(red, "sk-proj-") {
		t.Fatalf("RedactSecrets failed to redact: %q", red)
	}
	if mask := AddedRedactionMask("token = '[REDACTED]'", "token = 'real'"); mask == "" {
		t.Fatalf("expected AddedRedactionMask to detect newly added [REDACTED]")
	}
	if mask := AddedRedactionMask("token = '[REDACTED]'", "token = '[REDACTED]'"); mask != "" {
		t.Fatalf("expected AddedRedactionMask to allow existing [REDACTED], got %q", mask)
	}

	// Glob & path helpers
	if expanded := ExpandBraceGlob("*.{ts,tsx}"); len(expanded) != 2 || expanded[0] != "*.ts" || expanded[1] != "*.tsx" {
		t.Fatalf("ExpandBraceGlob = %+v", expanded)
	}
	if ExpandBraceGlob("bad;rm") != nil {
		t.Fatalf("expected invalid glob rejected")
	}
	if !IsOutsideRoot("/etc/passwd", "/workspace") || IsOutsideRoot("src/index.ts", "/workspace") {
		t.Fatalf("IsOutsideRoot mismatch")
	}
	if ResolvePath("src/a.ts", "/workspace") != "/workspace/src/a.ts" {
		t.Fatalf("ResolvePath mismatch")
	}
	if !CommandStartsWithCdInto("cd /tmp/work && ls", "/tmp/work", "/workspace") {
		t.Fatalf("CommandStartsWithCdInto mismatch")
	}

	// StreamingBackgroundCommand & repeated suite run error
	stream := StreamingBackgroundCommand("npx playwright test e2e/a.spec.ts 2>&1 | tail -30", nil, "/tmp/mol-bg-1.playwright.json")
	if stream.Error != "" || strings.Contains(stream.Command, "tail -30") || !strings.Contains(stream.Command, "--reporter=list,json") || !strings.Contains(stream.Command, PlaywrightFailuresInlineEnv) {
		t.Fatalf("unexpected StreamingBackgroundCommand: %+v", stream)
	}
	if repErr := RepeatedSuiteRunError("npx playwright test e2e/a.spec.ts; npx playwright test e2e/a.spec.ts"); repErr == "" {
		t.Fatalf("expected RepeatedSuiteRunError for identical chained suite runs")
	}
	if repOK := RepeatedSuiteRunError("npx playwright test e2e/a.spec.ts && npx playwright test e2e/b.spec.ts"); repOK != "" {
		t.Fatalf("expected distinct spec runs allowed, got %q", repOK)
	}

	// Whitespace-tolerant replace & HTML outline & parse check
	out, ok := WhitespaceTolerantReplace("function f() {\n    return 1\n}\n", "  return 1", "    return 2")
	if !ok || !strings.Contains(out, "return 2") {
		t.Fatalf("WhitespaceTolerantReplace failed: (%q, %v)", out, ok)
	}
	if !LooksLikeHTML("<!doctype html><html><head><title>App</title></head><body><div id=\"root\"></div></body></html>") {
		t.Fatalf("LooksLikeHTML false")
	}
	if outline := HTMLOutline("<!doctype html>\n<html>\n<head>\n<title>App</title>\n</head>\n<body>\n<div id=\"root\"></div>\n</body>\n</html>", "index.html"); !strings.Contains(outline, "<title>App</title>") {
		t.Fatalf("unexpected HTMLOutline: %q", outline)
	}
	if ParseCheckCommand("/workspace/app/src/index.ts") == "" || ParseCheckCommand("/workspace/README.md") != "" {
		t.Fatalf("ParseCheckCommand mismatch")
	}
	if fl := FusedLine("const a = 1const b = 2\n", "const a = 1"); fl == nil || fl.Line != 1 {
		t.Fatalf("FusedLine = %+v", fl)
	}

	// Failure clustering & repeating failures
	pwLog := strings.Join([]string{
		"Running 6 tests using 1 worker",
		"  ✘  1 [chromium] › e2e/a.spec.ts:10:5 › first test (5.1s)",
		"  ✘  2 [chromium] › e2e/b.spec.ts:20:5 › second test (5.2s)",
		"  ✘  3 [chromium] › e2e/c.spec.ts:30:5 › third test (5.0s)",
		"",
		"  1) [chromium] › e2e/a.spec.ts:10:5 › first test",
		"     Error: expect(page).toHaveURL('/dashboard')",
		"  2) [chromium] › e2e/b.spec.ts:20:5 › second test",
		"     Error: expect(page).toHaveURL('/dashboard')",
		"  3) [chromium] › e2e/c.spec.ts:30:5 › third test",
		"     Error: expect(page).toHaveURL('/dashboard')",
	}, "\n")
	rep := FindRepeatingFailure(pwLog)
	if rep == nil || rep.Count < 3 || rep.Message == nil {
		t.Fatalf("expected repeating failure, got %+v", rep)
	}
	univ := DetectUniversalCause(pwLog, rep, "npx playwright test")
	if univ == nil {
		t.Fatalf("expected universal cause across 3 files")
	}
	if EarlyReturnCause(rep, univ) == nil {
		t.Fatalf("expected EarlyReturnCause non-nil")
	}
	causeNote := FailureCausesNote(pwLog, nil, &FailureRunContext{Command: "npx playwright test", Cwd: "/workspace"}, nil, nil)
	if causeNote == "" || !strings.Contains(causeNote, "toHaveURL") {
		t.Fatalf("unexpected FailureCausesNote: %q", causeNote)
	}
	repNote := RepeatingFailureNote(*rep, RepeatingFailureNoteOptions{
		TaskID:    "mol-bg-1-abc",
		Log:       "/tmp/mol-bg-1-abc.log",
		Stop:      "sh /tmp/mol-bg-1-abc.stop",
		Universal: univ,
		Run:       &FailureRunContext{Command: "npx playwright test", Cwd: "/workspace"},
	})
	if !strings.Contains(repNote, "sh /tmp/mol-bg-1-abc.stop") {
		t.Fatalf("unexpected RepeatingFailureNote: %q", repNote)
	}
}
