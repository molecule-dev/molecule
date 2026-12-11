package aitools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ai"
)

func callToolJSON(t *testing.T, tools map[string]ai.Tool, name string, payload any) map[string]any {
	t.Helper()
	tool, ok := tools[name]
	if !ok {
		t.Fatalf("tool %q not found", name)
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	out, err := tool.Execute(context.Background(), raw)
	if err != nil {
		t.Fatalf("%s Execute error: %v", name, err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(out, &decoded); err != nil {
		t.Fatalf("%s invalid JSON result %q: %v", name, string(out), err)
	}
	return decoded
}

func TestToolSchemasAndExportedToolHelpers(t *testing.T) {
	schemas := ToolSchemas()
	names := AllToolSchemaNames()
	if len(schemas) != 13 || len(names) != 13 {
		t.Fatalf("expected 13 tool schemas, got map=%d names=%d", len(schemas), len(names))
	}
	for _, name := range names {
		s, ok := ToolSchemaByName(name)
		if !ok || s.Name != name || s.Description == "" {
			t.Fatalf("missing/invalid schema %q: %+v", name, s)
		}
		var parsed map[string]any
		if err := json.Unmarshal(s.Parameters, &parsed); err != nil || parsed["type"] != "object" {
			t.Fatalf("schema %q parameters invalid JSON object: %v", name, err)
		}
	}

	if TaskStopFile("mol-bg-1-abc") != "/tmp/mol-bg-1-abc.stop" {
		t.Fatalf("unexpected TaskStopFile")
	}
	stopScript := TaskStopScript("mol-bg-1-abc")
	if !strings.Contains(stopScript, "/tmp/mol-bg-1-abc.pid") || !strings.Contains(stopScript, "echo 143 > /tmp/mol-bg-1-abc.exit") {
		t.Fatalf("unexpected TaskStopScript: %q", stopScript)
	}
	if dist := MoleculeDistReadNote("/workspace/node_modules/@molecule/api-auth/dist/index.d.ts"); !strings.Contains(dist, "read_molecule_doc") {
		t.Fatalf("unexpected MoleculeDistReadNote: %q", dist)
	}
	if MoleculeDistReadNote("/workspace/src/index.ts") != "" {
		t.Fatalf("expected empty dist note for app src")
	}
	if cmd := RegisteredTaskLogCommand("mol-bg-abc123-def456"); !strings.Contains(cmd, "/tmp/mol-bg-abc123-def456.log") {
		t.Fatalf("unexpected RegisteredTaskLogCommand: %q", cmd)
	}
	if RegisteredTaskLogCommand("../etc/passwd") != "" {
		t.Fatalf("invalid task id must return empty command")
	}

	// InstalledPackageWriteRefusal
	ctx := context.Background()
	refusal := InstalledPackageWriteRefusal(ctx, "/workspace/node_modules/@molecule/api-auth/dist/index.js", func(context.Context, string) (InstalledPackageFacts, error) {
		return InstalledPackageFacts{Symlink: false, Installed: true}, nil
	})
	if !strings.Contains(refusal, "@molecule/api-auth") || !strings.Contains(refusal, "npm pack") {
		t.Fatalf("expected installed package refusal, got %q", refusal)
	}
	// Symlink entry itself is allowed to be removed/modified.
	if r := InstalledPackageWriteRefusal(ctx, "/workspace/e2e/node_modules", func(context.Context, string) (InstalledPackageFacts, error) {
		return InstalledPackageFacts{Symlink: true, Installed: true}, nil
	}); r != "" {
		t.Fatalf("expected symlink node_modules entry allowed, got %q", r)
	}
	// Scratch path is always allowed.
	if r := InstalledPackageWriteRefusal(ctx, "/workspace/.mol-scratch/node_modules/pkg/a.js", nil); r != "" {
		t.Fatalf("expected .mol-scratch allowed, got %q", r)
	}
}

func TestBuildToolsFullSuiteEndToEnd(t *testing.T) {
	root := t.TempDir()
	backend := CreateLocalBackend(root)

	var diffEvents []FileDiffEvent
	var changeEvents []FileChangeEvent
	var mu sync.Mutex

	toolsSlice := BuildTools(backend, &ToolBuildConfig{
		PathGuards:             BoolPtr(true),
		SymlinkGuards:          BoolPtr(true),
		RedactSecrets:          BoolPtr(true),
		BlockDangerousCommands: true,
		BlockCommand: func(command, _ string) string {
			if strings.Contains(command, "FORBIDDEN_CMD") {
				return "blocked by custom policy"
			}
			return ""
		},
		OutlineLargeHTML: func() bool { return true },
		OnFileDiff: func(ev FileDiffEvent) {
			mu.Lock()
			diffEvents = append(diffEvents, ev)
			mu.Unlock()
		},
		OnFileChange: func(ev FileChangeEvent) {
			mu.Lock()
			changeEvents = append(changeEvents, ev)
			mu.Unlock()
		},
	})
	if len(toolsSlice) != 13 {
		t.Fatalf("expected 13 tools from BuildTools, got %d", len(toolsSlice))
	}
	tools := make(map[string]ai.Tool, len(toolsSlice))
	for _, tool := range toolsSlice {
		tools[tool.Name] = tool
	}

	// Include / Exclude filtering
	scoped := BuildTools(backend, &ToolBuildConfig{Include: []string{"read_file", "list_files"}, Exclude: []string{"list_files"}})
	if len(scoped) != 1 || scoped[0].Name != "read_file" {
		t.Fatalf("unexpected include/exclude result: %+v", scoped)
	}

	// 1. create_directory & write_file & read_file & list_files
	cdRes := callToolJSON(t, tools, "create_directory", map[string]any{"path": "src"})
	if cdRes["ok"] != true {
		t.Fatalf("create_directory failed: %+v", cdRes)
	}
	wfRes := callToolJSON(t, tools, "write_file", map[string]any{
		"path":    "src/app.mjs",
		"content": "export function greet(name) {\n  return `hello ${name}`\n}\n",
	})
	if wfRes["ok"] != true || wfRes["excerpt"] == nil || wfRes["syntaxError"] != nil {
		t.Fatalf("write_file failed: %+v", wfRes)
	}

	// Writing broken JS reports syntaxError inline.
	badRes := callToolJSON(t, tools, "write_file", map[string]any{
		"path":    "src/broken.mjs",
		"content": "export function bad( {\n",
	})
	if badRes["ok"] != true || badRes["syntaxError"] == nil {
		t.Fatalf("expected syntaxError on broken JS: %+v", badRes)
	}

	// Writing a redaction placeholder is refused unless intentional_redaction_placeholder: true.
	maskRef := callToolJSON(t, tools, "write_file", map[string]any{
		"path":    "src/mask.txt",
		"content": "token=[REDACTED]\n",
	})
	if !strings.Contains(maskRef["error"].(string), "intentional_redaction_placeholder") {
		t.Fatalf("expected redaction placeholder refusal: %+v", maskRef)
	}
	maskOK := callToolJSON(t, tools, "write_file", map[string]any{
		"path":                              "src/mask.txt",
		"content":                           "token=[REDACTED]\n",
		"intentional_redaction_placeholder": true,
	})
	if maskOK["ok"] != true {
		t.Fatalf("expected intentional placeholder write to succeed: %+v", maskOK)
	}

	// Path guard refuses escaping workspace.
	escRes := callToolJSON(t, tools, "read_file", map[string]any{"path": "/etc/passwd"})
	if !strings.Contains(escRes["error"].(string), "outside the workspace") {
		t.Fatalf("expected pathGuard refusal: %+v", escRes)
	}

	// Symlink guard refuses symlink pointing outside workspace.
	outsideFile := filepath.Join(t.TempDir(), "out.txt")
	_ = os.WriteFile(outsideFile, []byte("secret"), 0o600)
	_ = os.Symlink(outsideFile, filepath.Join(root, "escape-link.txt"))
	symRes := callToolJSON(t, tools, "read_file", map[string]any{"path": "escape-link.txt"})
	if !strings.Contains(symRes["error"].(string), "Access denied") {
		t.Fatalf("expected symlinkGuard refusal: %+v", symRes)
	}

	// read_file single, batch paths, directory DWIM, ENOENT parent listing, empty file, binary file.
	rfRes := callToolJSON(t, tools, "read_file", map[string]any{"path": "src/app.mjs"})
	if !strings.Contains(rfRes["content"].(string), "export function greet") {
		t.Fatalf("unexpected read_file content: %+v", rfRes)
	}
	batchRes := callToolJSON(t, tools, "read_file", map[string]any{"paths": []string{"src/app.mjs", "src/mask.txt"}})
	if files, ok := batchRes["files"].([]any); !ok || len(files) != 2 {
		t.Fatalf("unexpected batch read_file: %+v", batchRes)
	}
	dirDWIM := callToolJSON(t, tools, "read_file", map[string]any{"path": "src"})
	if dirDWIM["isDirectory"] != true {
		t.Fatalf("expected directory DWIM on read_file(src): %+v", dirDWIM)
	}
	missRes := callToolJSON(t, tools, "read_file", map[string]any{"path": "src/missing.mjs"})
	if !strings.Contains(missRes["error"].(string), "app.mjs") {
		t.Fatalf("expected ENOENT parent listing mentioning app.mjs: %+v", missRes)
	}
	_ = os.WriteFile(filepath.Join(root, "empty.txt"), nil, 0o600)
	emptyRes := callToolJSON(t, tools, "read_file", map[string]any{"path": "empty.txt"})
	if emptyRes["empty"] != true {
		t.Fatalf("expected empty:true on 0-byte file: %+v", emptyRes)
	}
	_ = os.WriteFile(filepath.Join(root, "img.png"), []byte{0x89, 0x50, 0x4e, 0x47, 0x00, 0x01}, 0o600)
	binRes := callToolJSON(t, tools, "read_file", map[string]any{"path": "img.png"})
	if !strings.Contains(binRes["error"].(string), "binary file (png") {
		t.Fatalf("expected binary file refusal: %+v", binRes)
	}

	// list_files
	lfRes := callToolJSON(t, tools, "list_files", map[string]any{"path": "src"})
	if entries, ok := lfRes["entries"].([]any); !ok || len(entries) < 2 {
		t.Fatalf("unexpected list_files: %+v", lfRes)
	}

	// 2. edit_file: single, batch, mutual exclusion, boundary-newline skip, alreadyApplied, divergence.
	mixRes := callToolJSON(t, tools, "edit_file", map[string]any{
		"path":         "src/app.mjs",
		"old_string":   "greet",
		"new_string":   "hi",
		"replacements": []map[string]any{{"old_string": "hello", "new_string": "hi"}},
	})
	if !strings.Contains(mixRes["error"].(string), "both edit formats") {
		t.Fatalf("expected mutual exclusion refusal: %+v", mixRes)
	}
	editOK := callToolJSON(t, tools, "edit_file", map[string]any{
		"path":       "src/app.mjs",
		"old_string": "  return `hello ${name}`",
		"new_string": "  return `welcome ${name}, glad you are here!`",
	})
	if editOK["ok"] != true || editOK["excerpt"] == nil {
		t.Fatalf("edit_file failed: %+v", editOK)
	}
	// Repeating the same distinctive edit reports alreadyApplied without failing.
	alreadyRes := callToolJSON(t, tools, "edit_file", map[string]any{
		"path":       "src/app.mjs",
		"old_string": "  return `hello ${name}`",
		"new_string": "  return `welcome ${name}, glad you are here!`",
	})
	if alreadyRes["ok"] != true || alreadyRes["alreadyApplied"] != float64(1) {
		t.Fatalf("expected alreadyApplied=1: %+v", alreadyRes)
	}
	// Boundary-newline-only edit is skipped rather than fusing lines.
	skipRes := callToolJSON(t, tools, "edit_file", map[string]any{
		"path":       "src/app.mjs",
		"old_string": "export function greet(name) {\n",
		"new_string": "export function greet(name) {",
	})
	if skipRes["skippedNote"] == nil {
		t.Fatalf("expected skippedNote for boundary-newline removal: %+v", skipRes)
	}

	// 3. search_files & find_files
	sfRes := callToolJSON(t, tools, "search_files", map[string]any{
		"pattern":      "welcome|broken",
		"include":      "*.{mjs,ts}",
		"contextLines": 1,
	})
	if matches, ok := sfRes["matches"].([]any); !ok || len(matches) == 0 {
		t.Fatalf("expected search_files matches: %+v", sfRes)
	}
	ffRes := callToolJSON(t, tools, "find_files", map[string]any{"pattern": "*.{mjs,txt}"})
	if files, ok := ffRes["files"].([]any); !ok || len(files) < 2 {
		t.Fatalf("expected find_files hits: %+v", ffRes)
	}

	// 4. rename_file & delete_file
	renRes := callToolJSON(t, tools, "rename_file", map[string]any{"old_path": "src/broken.mjs", "new_path": "src/moved.mjs"})
	if renRes["ok"] != true {
		t.Fatalf("rename_file failed: %+v", renRes)
	}
	delRes := callToolJSON(t, tools, "delete_file", map[string]any{"path": "src/moved.mjs"})
	if delRes["ok"] != true {
		t.Fatalf("delete_file failed: %+v", delRes)
	}

	// 5. save_plan & load_skill
	planReject := callToolJSON(t, tools, "save_plan", map[string]any{"name": "My Plan", "content": "No checkboxes here"})
	if !strings.Contains(planReject["error"].(string), "markdown checklist") {
		t.Fatalf("expected save_plan checklist rejection: %+v", planReject)
	}
	planOK := callToolJSON(t, tools, "save_plan", map[string]any{"name": "My Plan", "markdown": "## Steps\n- [ ] Step one\n"})
	if planOK["ok"] != true || !strings.Contains(planOK["path"].(string), "01-my-plan-") {
		t.Fatalf("save_plan failed: %+v", planOK)
	}

	_ = os.MkdirAll(filepath.Join(root, ".agents", "skills", "verify"), 0o755)
	_ = os.WriteFile(filepath.Join(root, ".agents", "skills", "verify", "SKILL.md"), []byte("# Verify Skill\n"), 0o600)
	skRes := callToolJSON(t, tools, "load_skill", map[string]any{"name": "verify"})
	if !strings.Contains(skRes["content"].(string), "Verify Skill") {
		t.Fatalf("load_skill failed: %+v", skRes)
	}

	// 6. exec_command: normal, alias `cmd`, dangerous block, custom block, foreground server refusal, background + wait_for_task
	exRes := callToolJSON(t, tools, "exec_command", map[string]any{"cmd": "echo hello-go"})
	if exRes["exitCode"] != float64(0) || !strings.Contains(exRes["stdout"].(string), "hello-go") {
		t.Fatalf("exec_command failed: %+v", exRes)
	}
	blockedCustom := callToolJSON(t, tools, "exec_command", map[string]any{"command": "echo FORBIDDEN_CMD"})
	if blockedCustom["error"] != "blocked by custom policy" {
		t.Fatalf("expected custom blockCommand refusal: %+v", blockedCustom)
	}
	blockedDanger := callToolJSON(t, tools, "exec_command", map[string]any{"command": "printenv"})
	if blockedDanger["error"] == nil || !strings.Contains(blockedDanger["error"].(string), "Command blocked") {
		t.Fatalf("expected dangerous command refusal: %+v", blockedDanger)
	}
	blockedServer := callToolJSON(t, tools, "exec_command", map[string]any{"command": "npx vite preview --port 4173"})
	if !strings.Contains(blockedServer["error"].(string), "run_in_background") {
		t.Fatalf("expected foreground server refusal: %+v", blockedServer)
	}

	// Background launch + wait_for_task
	bgRes := callToolJSON(t, tools, "exec_command", map[string]any{
		"command":           "echo bg-output-line",
		"run_in_background": true,
	})
	taskID, _ := bgRes["taskId"].(string)
	if !strings.HasPrefix(taskID, "mol-bg-") {
		t.Fatalf("expected mol-bg-* taskId, got %+v", bgRes)
	}
	waitRes := callToolJSON(t, tools, "wait_for_task", map[string]any{"taskId": taskID, "timeout": 10000})
	if waitRes["status"] != "completed" || waitRes["exitCode"] != float64(0) || !strings.Contains(waitRes["stdout"].(string), "bg-output-line") {
		t.Fatalf("wait_for_task failed: %+v", waitRes)
	}
	// Clean up temp files created in /tmp by background test task
	for _, ext := range []string{".sh", ".log", ".exit", ".pid", ".stop"} {
		_ = os.Remove("/tmp/" + taskID + ext)
	}

	// wait_for_task rejects invalid taskId
	badWait := callToolJSON(t, tools, "wait_for_task", map[string]any{"taskId": "../bad"})
	if badWait["error"] == nil {
		t.Fatalf("expected invalid taskId error: %+v", badWait)
	}

	// Concurrent execution check under -race
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := callToolJSON(t, tools, "read_file", map[string]any{"path": "src/app.mjs"})
			if r["content"] == nil {
				t.Errorf("concurrent read_file missing content: %+v", r)
			}
		}()
	}
	wg.Wait()

	mu.Lock()
	if len(diffEvents) == 0 || len(changeEvents) == 0 {
		t.Fatalf("expected OnFileDiff and OnFileChange callbacks to fire")
	}
	mu.Unlock()
}
