package aitools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	posixpath "path"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/ai"
)

const (
	// SplitWorkAdvice is the closing advice on an over-budget message for a non-suite command.
	SplitWorkAdvice = "Run a smaller unit per command (one test file, one build step) instead of chaining a build and a whole suite."

	// SuiteOverBudgetAdvice is the closing advice on an over-budget message for a test suite command.
	SuiteOverBudgetAdvice = "A test suite is not a bigger unit to split: stopped here it reports no tally at all, so nothing in this result says which test or request never finished — run it in the background (`run_in_background`, then `wait_for_task`), which takes it off this budget and writes its output to a log, and read that log (or the app's own log) for what it was waiting on."

	overCeilingGraceDefaultMS      = 45_000
	ceilingFittedSlackSeconds      = 30
	searchTimeoutMS                = 10_000
	ceilingNoteMinUsed             = 0.5
	maxReportedReplacementFailures = 5
	listFilesHeadEntries           = 20
	binarySampleChars              = 512
	binaryMinReplacements          = 8
	binaryReplacementDensity       = 0.05
	outsideWorkspaceError          = "Access denied: path resolves outside the project workspace"
	moleculeCatalogPointer         = "use find_package(query) to search the @molecule catalog by what you need, and read_molecule_doc(name) for one package"
	includeGlobError               = "Invalid include glob pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ), " + BraceGlobHint
	findPatternError               = "Invalid pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ) (brackets/parens support Next.js route dirs like [id] or (group)), " + BraceGlobHint
	filteredExitNote               = "No exit code is reported for this run: a stage after the test runner produced the pipeline’s code (or the code says 0 beside a failure in the tally), so read the pass/fail tally in the log instead."
	unplacedKeptNote               = "The suite sits inside a `sh -c` string, so its stages cannot be placed in the command’s own text; nothing follows the runner there, so the exit code above is the run’s own — read the pass/fail tally in the log for the verdict."
	unplacedPipedNote              = "The suite sits inside a `sh -c` string, so its stages cannot be placed in the command’s own text, and a stage after the runner may have produced the pipeline’s code: none is reported, so read the pass/fail tally in the log instead."
	taskEndLookMS                  = 3_000
	taskPollMS                     = 2_000
	taskOutputEndBytes             = 4_000
)

var sandboxStartingBackoffMS = []int{300, 800, 1_500}

var binaryFileExtensions = map[string]bool{
	"avif": true, "gif": true, "gz": true, "ico": true, "jpeg": true, "jpg": true,
	"otf": true, "pdf": true, "png": true, "tgz": true, "ttf": true, "wasm": true,
	"webp": true, "woff": true, "woff2": true, "zip": true,
}

var (
	reTaskID                 = regexp.MustCompile(`^mol-bg-[a-z0-9]+-[a-z0-9]+$`)
	reMoleculeDistRead       = regexp.MustCompile(`node_modules/@molecule/([a-z0-9-]+)/dist/`)
	reMoleculeNodeModulesPkg = regexp.MustCompile(`node_modules/(@molecule/[^/]+)/`)
	reNodeModulesEntry       = regexp.MustCompile(`(?:^|/)node_modules(?:/|$)`)
	reNodeModulesPkgName     = regexp.MustCompile(`node_modules/((?:@[^/]+/)?[^/]+)(?:/|$)`)
	reScopeOnlyPkg           = regexp.MustCompile(`^@[^/]+$`)
	reMolScratchPath         = regexp.MustCompile(`(?:^|/)\.mol-scratch(?:/|$)`)
	reSafeExcludedDir        = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	reTrailingDigits         = regexp.MustCompile(`(\d+)\s*$`)
	reAllDigits              = regexp.MustCompile(`^\d+$`)
	reSandboxNotFoundName    = regexp.MustCompile(`(?i)^SandboxNotFound(?:Error)?$`)
	reSandboxStartingMsg     = regexp.MustCompile(`(?i)not (?:found|running)|notfound|not attached|still starting`)
	rePkgCatalogMolecule     = regexp.MustCompile(`(^|/)node_modules/@molecule$`)
	rePkgCatalogRoot         = regexp.MustCompile(`(^|/)node_modules$`)
	reJSXInTS                = regexp.MustCompile(`(?i)Expected ">" but found|JSX`)
	reNotFoundMsg            = regexp.MustCompile(`(?i)No such file or directory|does not exist|ENOENT`)
	reListNotFoundMsg        = regexp.MustCompile(`(?i)No such file or directory|cannot access|does not exist|ENOENT`)
	reMolBridgeComment       = regexp.MustCompile(`<!--\s*mol:[a-z0-9-]+-(?:bridge|shim)`)
	reImportBlockDouble      = regexp.MustCompile(`^(?:\s*import\b[^;]*?\bfrom\s+"([^"]+)"\s*;?)+\s*$`)
	reImportBlockSingle      = regexp.MustCompile(`^(?:\s*import\b[^;]*?\bfrom\s+'([^']+)'\s*;?)+\s*$`)
	reImportStmtStart        = regexp.MustCompile(`^\s*import\b`)
	reGrepMatchLine          = regexp.MustCompile(`^(.+?):(\d+):(.*)$`)
	reGrepContextLine        = regexp.MustCompile(`^(.+?)-(\d+)-(.*)$`)
	reChecklistLine          = regexp.MustCompile(`(?m)^\s*[-*] \[[ xX]\]`)
	rePlanSlugBad            = regexp.MustCompile(`[^a-z0-9]+`)
	rePlanSeqPrefix          = regexp.MustCompile(`^(\d+)-`)
	reLeadingDotSlashes      = regexp.MustCompile(`^(?:\.?/)+`)
	rePipeTailHead           = regexp.MustCompile(`\|\s*(?:tail|head)\b`)
)

// InstalledPackageFacts reports filesystem facts about a node_modules write target.
type InstalledPackageFacts struct {
	Symlink   bool `json:"symlink"`
	Installed bool `json:"installed"`
}

// InstalledPackageProbe inspects the target filesystem for InstalledPackageFacts.
type InstalledPackageProbe func(ctx context.Context, path string) (InstalledPackageFacts, error)

type bgTaskRunRecord struct {
	command          string
	cwd              string
	hasCwd           bool
	diagnosticCauses map[string]bool
}

type bgTaskRegistry struct {
	mu                   sync.Mutex
	waitedByTask         map[string]int64
	logBytesByTask       map[string]int
	outputFileByTask     map[string]string
	reportByTask         map[string]string
	detachedByTask       map[string]bool
	inlineFailuresByTask map[string]bool
	runByTask            map[string]*bgTaskRunRecord
	runOrder             []string
	diagnosticStepByTask map[string]string
	outputFileProbed     map[string]bool
	repeatingCauseNoted  map[string]bool
	midRunLeadNoted      map[string]bool
	launchedByBackend    map[any]map[string]bool
}

var bgTasks = &bgTaskRegistry{
	waitedByTask:         make(map[string]int64),
	logBytesByTask:       make(map[string]int),
	outputFileByTask:     make(map[string]string),
	reportByTask:         make(map[string]string),
	detachedByTask:       make(map[string]bool),
	inlineFailuresByTask: make(map[string]bool),
	runByTask:            make(map[string]*bgTaskRunRecord),
	diagnosticStepByTask: make(map[string]string),
	outputFileProbed:     make(map[string]bool),
	repeatingCauseNoted:  make(map[string]bool),
	midRunLeadNoted:      make(map[string]bool),
	launchedByBackend:    make(map[any]map[string]bool),
}

func backendMapKey(backend ExecutionBackend) (any, bool) {
	if backend == nil {
		return nil, false
	}
	t := reflect.TypeOf(backend)
	if t == nil || !t.Comparable() {
		return nil, false
	}
	return backend, true
}

// ReadPlaywrightRunReport reads and summarizes a Playwright JSON report file and retains its attachments.
func ReadPlaywrightRunReport(
	ctx context.Context,
	backend ExecutionBackend,
	path string,
	sanitize func(string) string,
) PlaywrightRunReport {
	text, err := backend.ReadFile(ctx, path)
	if err != nil {
		reason := "the run left no report at this path"
		if err.Error() != "" {
			reason += fmt.Sprintf(" (%s)", err.Error())
		}
		return PlaywrightRunReport{
			Status:          PlaywrightReportMissing,
			Path:            path,
			Reason:          reason,
			Stats:           nil,
			Failures:        []PlaywrightReportTest{},
			OmittedFailures: 0,
		}
	}
	return RetainPlaywrightArtifacts(ctx, backend, SummarizePlaywrightReport(text, path, sanitize))
}

// TaskStopFile returns the stop script path for a background task handle.
func TaskStopFile(taskID string) string {
	return fmt.Sprintf("/tmp/%s.stop", taskID)
}

// TaskStopScript returns the POSIX shell script that stops a background task and its entire process tree.
func TaskStopScript(taskID string) string {
	return strings.Join([]string{
		fmt.Sprintf("# Stops background task %s and every process it started.", taskID),
		fmt.Sprintf("R=$(cat /tmp/%s.pid 2>/dev/null)", taskID),
		"all() {",
		`  echo "$1"`,
		`  k=$(cat /proc/"$1"/task/*/children 2>/dev/null) || k=$(pgrep -P "$1" 2>/dev/null)`,
		`  for c in $k; do all "$c"; done`,
		"}",
		`if [ -n "$R" ]; then`,
		`  P=$(all "$R")`,
		`  kill $P 2>/dev/null`,
		"  sleep 1",
		`  kill -9 $P 2>/dev/null`,
		"fi",
		fmt.Sprintf("[ -s /tmp/%s.exit ] || echo 143 > /tmp/%s.exit", taskID, taskID),
		"exit 0",
		"",
	}, "\n")
}

func taskPidsCommand(taskID string) string {
	return fmt.Sprintf(`R=$(cat /tmp/%s.pid 2>/dev/null); all() { echo "$1"; for c in $(pgrep -P "$1" 2>/dev/null); do all "$c"; done; }; all "$R" | tr "\n" " "`, taskID)
}

// TaskStopCommand returns the command to stop a running background task (`sh /tmp/<id>.stop` or a pid kill).
func TaskStopCommand(ctx context.Context, backend ExecutionBackend, taskID string) string {
	fallback := fmt.Sprintf("kill $(cat /tmp/%s.pid)", taskID)
	stopFile := TaskStopFile(taskID)
	r, err := backend.Run(ctx, fmt.Sprintf("[ -s %s ] && echo MOL_STOP_SCRIPT || { %s; }", stopFile, taskPidsCommand(taskID)), &ExecOptions{Timeout: 10_000})
	if err != nil {
		return fallback
	}
	if strings.TrimSpace(r.Stdout) == "MOL_STOP_SCRIPT" {
		return "sh " + stopFile
	}
	var pids []string
	for _, tok := range strings.Fields(r.Stdout) {
		if reAllDigits.MatchString(tok) {
			pids = append(pids, tok)
		}
	}
	if len(pids) > 0 {
		return "kill " + strings.Join(pids, " ")
	}
	return fallback
}

// MoleculeDistReadNote returns a pointer to read_molecule_doc when reading compiled @molecule dist files.
func MoleculeDistReadNote(p string) string {
	m := reMoleculeDistRead.FindStringSubmatch(p)
	if m == nil {
		return ""
	}
	pkg := m[1]
	tail := " For one signature, read the matching .d.ts file."
	if strings.HasSuffix(p, ".d.ts") {
		tail = " The declarations above are generated from it."
	}
	return fmt.Sprintf("This is @molecule/%s's compiled dist, not its API: read_molecule_doc(\"@molecule/%s\") returns its README.md — the functions, options and bond wiring — in one call.%s", pkg, pkg, tail)
}

// RegisteredTaskLogCommand returns the bounded log-read command for a registered background task id.
func RegisteredTaskLogCommand(taskID string) string {
	if !reTaskID.MatchString(taskID) {
		return ""
	}
	bgTasks.mu.Lock()
	own := bgTasks.outputFileByTask[taskID]
	bgTasks.mu.Unlock()
	if own != "" {
		return RunningLogReadCommand(fmt.Sprintf("/tmp/%s.log", taskID), own)
	}
	return RunningLogReadCommand(fmt.Sprintf("/tmp/%s.log", taskID))
}

func nodeModulesParts(p string) (entry string, name string, ok bool) {
	loc := reNodeModulesEntry.FindStringIndex(p)
	if loc == nil {
		return "", "", false
	}
	head := p[:loc[0]]
	sep := "/"
	if head == "" || strings.HasSuffix(head, "/") {
		sep = ""
	}
	entry = head + sep + "node_modules"
	if m := reNodeModulesPkgName.FindStringSubmatch(p[loc[0]:]); m != nil {
		name = m[1]
	}
	return entry, name, true
}

// ShellInstalledPackageProbe builds an InstalledPackageProbe backed by a shell command runner.
func ShellInstalledPackageProbe(run func(ctx context.Context, command string) (ExecResult, error)) InstalledPackageProbe {
	return func(ctx context.Context, p string) (InstalledPackageFacts, error) {
		entry, name, ok := nodeModulesParts(p)
		if !ok {
			return InstalledPackageFacts{}, nil
		}
		scopeOnly := name != "" && reScopeOnlyPkg.MatchString(name)
		var install string
		if name != "" && !scopeOnly {
			install = fmt.Sprintf("if [ -e %s ]; then echo installed; fi", ShellQuote(entry+"/"+name+"/package.json"))
		} else {
			target := entry
			if name != "" {
				target = entry + "/" + name
			}
			install = fmt.Sprintf("if find %s -maxdepth 3 -name package.json -print -quit 2>/dev/null | grep -q .; then echo installed; fi", ShellQuote(target))
		}
		res, err := run(ctx, fmt.Sprintf("if [ -L %s ]; then echo symlink; fi; %s", ShellQuote(entry), install))
		if err != nil {
			return InstalledPackageFacts{}, err
		}
		return InstalledPackageFacts{
			Symlink:   strings.Contains(res.Stdout, "symlink"),
			Installed: strings.Contains(res.Stdout, "installed"),
		}, nil
	}
}

// InstalledPackageWriteRefusal returns a model-facing refusal when writing inside an installed package,
// or "" when the write target is allowed.
func InstalledPackageWriteRefusal(ctx context.Context, p string, probe InstalledPackageProbe) string {
	entry, name, ok := nodeModulesParts(p)
	if !ok {
		return ""
	}
	if reMolScratchPath.MatchString(p) {
		return ""
	}
	symlink := false
	installed := true
	if probe != nil {
		if facts, err := probe(ctx, p); err == nil {
			symlink = facts.Symlink
			installed = facts.Installed
		}
	}
	if name == "" && (symlink || !installed) {
		return ""
	}
	if name != "" && !installed {
		return ""
	}
	dir := ""
	what := "an installed node_modules tree"
	if name != "" {
		dir = entry + "/" + name
		what = "the installed package " + name
	}
	change := "Installed packages are read-only: the next install replaces that file and a deploy never carries it. Change its behaviour from your app instead (its options, your own handler, a bond), and where the package itself is wrong, report it rather than patching it here. Reading these files is fine."
	restore := ""
	if name != "" && dir != "" {
		restore = fmt.Sprintf(
			" If you have already overwritten one there, restore the package before anything else: `npm pack %s@<version>` (the version is in %s/package.json), then `tar -xzf <the tarball npm pack printed> --strip-components=1 -C %s` — never a hand-edit.",
			name, dir, dir,
		)
	}
	return fmt.Sprintf("Not written: %s is inside %s (node_modules). %s%s", p, what, change, restore)
}

type replacementFailure struct {
	index   int
	start   string
	message string
}

func batchFailureError(p string, total int, failures []replacementFailure) string {
	if total == 1 && len(failures) == 1 {
		return failures[0].message
	}
	shown := failures
	if len(shown) > maxReportedReplacementFailures {
		shown = shown[:maxReportedReplacementFailures]
	}
	omitted := len(failures) - len(shown)
	blocks := make([]string, len(shown))
	for i, f := range shown {
		head := ""
		if f.start != "" {
			head = fmt.Sprintf(` (its old_string starts "%s")`, f.start)
		}
		blocks[i] = fmt.Sprintf("Replacement %d of %d failed%s:\n%s", f.index, total, head, f.message)
	}
	tail := ""
	if omitted > 0 {
		plural := "s"
		if omitted == 1 {
			plural = ""
		}
		tail = fmt.Sprintf("\n\n(%d more replacement%s also failed and are not shown.)", omitted, plural)
	}
	return fmt.Sprintf(
		"edit_file (%s): nothing was written — %d of the %d replacements do not match the file, and the batch is all-or-nothing, so re-send it with every one of these fixed.\n\n%s%s",
		p, len(failures), total, strings.Join(blocks, "\n\n"), tail,
	)
}

func sandboxStillStarting(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return reSandboxStartingMsg.MatchString(msg) || reSandboxNotFoundName.MatchString(msg)
}

func packageCatalogKind(p string) string {
	if rePkgCatalogMolecule.MatchString(p) {
		return "molecule"
	}
	if rePkgCatalogRoot.MatchString(p) {
		return "packages"
	}
	return ""
}

func joinFindArgs(args []string) string {
	if len(args) == 1 {
		return args[0]
	}
	return `\( ` + strings.Join(args, " -o ") + ` \)`
}

func findArgsForPatterns(patterns []string) string {
	args := make([]string, len(patterns))
	for i, p := range patterns {
		args[i] = FindPatternArgs(p)
	}
	return joinFindArgs(args)
}

func marshalToolResult(v any) (json.RawMessage, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func sleepWithContext(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func inputFloatPtr(input map[string]any, key string) *float64 {
	v, ok := input[key]
	if !ok || v == nil {
		return nil
	}
	if f, ok := jsonFloat(v); ok {
		return &f
	}
	return nil
}

func inputString(input map[string]any, key string) string {
	if v, ok := input[key].(string); ok {
		return v
	}
	return ""
}

type toolBuilder struct {
	backend                ExecutionBackend
	batch                  BatchFileBackend
	config                 ToolBuildConfig
	root                   string
	pathGuards             bool
	symlinkGuards          bool
	doRedact               bool
	blockDangerousCommands bool
	execTimeoutMS          int
	commandBudgetMS        int
	waitCeilingMS          int
	overCeilingGraceMS     int
	excludedDirs           []string
	readStateMu            sync.Mutex
	windowedReads          map[string]bool
	wholeReturned          map[string]string
}

// BuildTools constructs the complete guarded ai.Tool suite bound to backend and config.
func BuildTools(backend ExecutionBackend, config *ToolBuildConfig) []ai.Tool {
	cfg := ToolBuildConfig{}
	if config != nil {
		cfg = *config
	}
	pathGuards := boolDefault(cfg.PathGuards, true)
	symlinkGuards := boolDefault(cfg.SymlinkGuards, false)
	doRedact := boolDefault(cfg.RedactSecrets, true)
	execTimeoutMS := cfg.ExecTimeoutMS
	if execTimeoutMS <= 0 {
		execTimeoutMS = 120_000
	}
	overCeilingGraceMS := cfg.OverCeilingGraceMS
	if overCeilingGraceMS <= 0 {
		overCeilingGraceMS = overCeilingGraceDefaultMS
	}
	var waitCeilingMS int
	if cfg.WaitBudgetMS <= 0 {
		base := cfg.CommandBudgetMS
		if base <= 0 {
			base = 290_000
		}
		waitCeilingMS = max(5_000, base-10_000)
	} else {
		waitCeilingMS = max(5_000, cfg.WaitBudgetMS)
	}
	root := posixpath.Clean(backend.ProjectRoot())
	if !strings.HasPrefix(root, "/") {
		root = "/" + root
	}
	if backend.HostFS() && (!pathGuards || !symlinkGuards) {
		var off []string
		if !pathGuards {
			off = append(off, "`pathGuards`")
		}
		if !symlinkGuards {
			off = append(off, "`symlinkGuards`")
		}
		log.Printf(
			"[ai-tools] %s disabled on a LOCAL-HOST backend (root %s) — model-driven file operations can escape the workspace via `..` paths or symlinks into the host filesystem. Contained agent runs should use the sandbox backend; host runs should enable both guards.",
			strings.Join(off, " and "), backend.ProjectRoot(),
		)
	}

	rawExcluded := DefaultSearchExcludedDirs
	if len(cfg.SearchExcludedDirs) > 0 {
		rawExcluded = cfg.SearchExcludedDirs
	}
	var excludedDirs []string
	for _, d := range rawExcluded {
		if reSafeExcludedDir.MatchString(d) {
			excludedDirs = append(excludedDirs, d)
		}
	}

	batch, _ := backend.(BatchFileBackend)
	tb := &toolBuilder{
		backend:                backend,
		batch:                  batch,
		config:                 cfg,
		root:                   root,
		pathGuards:             pathGuards,
		symlinkGuards:          symlinkGuards,
		doRedact:               doRedact,
		blockDangerousCommands: cfg.BlockDangerousCommands,
		execTimeoutMS:          execTimeoutMS,
		commandBudgetMS:        cfg.CommandBudgetMS,
		waitCeilingMS:          waitCeilingMS,
		overCeilingGraceMS:     overCeilingGraceMS,
		excludedDirs:           excludedDirs,
		windowedReads:          make(map[string]bool),
		wholeReturned:          make(map[string]string),
	}

	impls := map[string]func(ctx context.Context, input map[string]any) (any, error){
		"list_files":       tb.listFiles,
		"read_file":        tb.readFile,
		"write_file":       tb.writeFile,
		"edit_file":        tb.editFile,
		"search_files":     tb.searchFiles,
		"find_files":       tb.findFiles,
		"create_directory": tb.createDirectory,
		"rename_file":      tb.renameFile,
		"delete_file":      tb.deleteFile,
		"exec_command":     tb.execCommand,
		"load_skill":       tb.loadSkill,
		"wait_for_task":    tb.waitForTask,
		"save_plan":        tb.savePlan,
	}

	includeSet := make(map[string]bool, len(cfg.Include))
	for _, name := range cfg.Include {
		includeSet[name] = true
	}
	excludeSet := make(map[string]bool, len(cfg.Exclude))
	for _, name := range cfg.Exclude {
		excludeSet[name] = true
	}

	guardOpts := GuardOptions{
		RedactError: func(msg string) string {
			if tb.doRedact {
				return RedactSecrets(msg)
			}
			return msg
		},
	}

	schemas := ToolSchemas()
	orderedNames := AllToolSchemaNames()
	tools := make([]ai.Tool, 0, len(orderedNames))
	for _, name := range orderedNames {
		if len(cfg.Include) > 0 && !includeSet[name] {
			continue
		}
		if excludeSet[name] {
			continue
		}
		schema, ok := schemas[name]
		if !ok {
			continue
		}
		impl, ok := impls[name]
		if !ok {
			continue
		}
		normSchema := normalizableSchemaFromTool(schema.Name, schema.Parameters)
		guardedFn := GuardToolExecute(normSchema, impl, guardOpts)
		tools = append(tools, ai.Tool{
			Name:        schema.Name,
			Description: schema.Description,
			Schema:      bytes.Clone(schema.Parameters),
			Execute: func(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
				res, err := guardedFn(ctx, raw)
				if err != nil {
					return nil, err
				}
				return marshalToolResult(res)
			},
		})
	}
	return tools
}

func (tb *toolBuilder) excludesFor(p string) []string {
	if !reNodeModulesEntry.MatchString(p) {
		return tb.excludedDirs
	}
	out := make([]string, 0, len(tb.excludedDirs))
	for _, d := range tb.excludedDirs {
		if d != "dist" {
			out = append(out, d)
		}
	}
	return out
}

func (tb *toolBuilder) grepExcludeArgs(p string) string {
	dirs := tb.excludesFor(p)
	parts := make([]string, len(dirs))
	for i, d := range dirs {
		parts[i] = "--exclude-dir=" + ShellQuote(d)
	}
	return strings.Join(parts, " ")
}

func (tb *toolBuilder) findPruneArgs(p string) string {
	dirs := tb.excludesFor(p)
	if len(dirs) == 0 {
		return ""
	}
	parts := make([]string, len(dirs))
	for i, d := range dirs {
		parts[i] = "-name " + ShellQuote(d)
	}
	return `-mindepth 1 \( -type d \( ` + strings.Join(parts, " -o ") + ` \) -prune \) -o`
}

func (tb *toolBuilder) resolve(p string, use string) (string, error) {
	if tb.pathGuards && IsOutsideRoot(p, tb.root) {
		if use == "cwd" {
			return "", NewToolInputError(fmt.Sprintf(
				"`cwd` must be inside the workspace (%s); %s is outside it — leave `cwd` unset and start the command with `cd %s && `.",
				tb.root, p, p,
			))
		}
		return "", NewToolInputError(fmt.Sprintf(
			"%s is outside the workspace (%s). The file tools only reach files inside it — read or list anything else with exec_command (e.g. `cat %s` or `ls %s`).",
			p, tb.root, p, p,
		))
	}
	if tb.pathGuards {
		return ResolvePath(p, tb.root), nil
	}
	return p, nil
}

func (tb *toolBuilder) resolveExecCwd(requested string, command string) (string, error) {
	if tb.pathGuards && IsOutsideRoot(requested, tb.root) && command != "" && CommandStartsWithCdInto(command, requested, tb.root) {
		return tb.root, nil
	}
	return tb.resolve(requested, "cwd")
}

func (tb *toolBuilder) resolveWrite(ctx context.Context, p string) (string, error) {
	resolved, err := tb.resolve(p, "file")
	if err != nil {
		return "", err
	}
	probe := ShellInstalledPackageProbe(func(ctx context.Context, cmd string) (ExecResult, error) {
		return tb.backend.Run(ctx, cmd, &ExecOptions{Timeout: 8_000})
	})
	if refusal := InstalledPackageWriteRefusal(ctx, resolved, probe); refusal != "" {
		return "", NewToolInputError(refusal)
	}
	return resolved, nil
}

func (tb *toolBuilder) checkSymlink(ctx context.Context, p string, probe func(ctx context.Context) (string, error)) string {
	if !tb.symlinkGuards {
		return ""
	}
	var lastErr error
	var lastElapsed time.Duration
	attempts := 0
	for {
		attempts++
		started := time.Now()
		var realPath string
		var err error
		if probe != nil {
			realPath, err = probe(ctx)
		} else {
			res, runErr := tb.backend.Run(ctx, fmt.Sprintf("readlink -f %s 2>/dev/null || echo %s", ShellQuote(p), ShellQuote(p)), &ExecOptions{Timeout: 5_000})
			realPath = res.Stdout
			err = runErr
		}
		if err == nil {
			rp := strings.TrimSpace(realPath)
			prefix := tb.root + "/"
			if tb.root == "/" {
				prefix = "/"
			}
			if rp != "" && rp != tb.root && !strings.HasPrefix(rp, prefix) {
				return outsideWorkspaceError
			}
			return ""
		}
		lastErr = err
		lastElapsed = time.Since(started)
		var waitMS int
		if sandboxStillStarting(err) && attempts-1 < len(sandboxStartingBackoffMS) {
			waitMS = sandboxStartingBackoffMS[attempts-1]
		} else if !sandboxStillStarting(err) && attempts == 1 {
			waitMS = 300
		} else {
			break
		}
		if !sleepWithContext(ctx, time.Duration(waitMS)*time.Millisecond) {
			break
		}
	}
	timedOut := errors.Is(lastErr, context.DeadlineExceeded) || lastElapsed >= 4900*time.Millisecond
	if timedOut {
		return "Unable to verify path safety: the sandbox did not answer the check within 5 s (it may be restarting or out of memory), so the path was refused to stay safe. Retry in a moment; if every file tool fails this way, the sandbox needs a restart."
	}
	if sandboxStillStarting(lastErr) {
		return "Unable to verify path safety: the sandbox is still starting (its command channel is not attached yet), so the path was refused to stay safe. Retry in a few seconds — a freshly created sandbox can take a moment to attach."
	}
	msg := ""
	if lastErr != nil {
		msg = lastErr.Error()
		if len(msg) > 160 {
			msg = msg[:160]
		}
	}
	return fmt.Sprintf("Unable to verify path safety: the sandbox's command channel failed (Error: %s), so the path was refused to stay safe. Retry the call; if every file tool fails this way, the sandbox needs a restart.", msg)
}

func (tb *toolBuilder) readBeforeWrite(ctx context.Context, p string) (errMsg string, content *string, contentSet bool) {
	if tb.batch == nil {
		return tb.checkSymlink(ctx, p, nil), nil, false
	}
	probe := func(ctx context.Context) (string, error) {
		symRoot := ""
		if tb.symlinkGuards {
			symRoot = tb.root
		}
		res, err := tb.batch.ReadFileForUpdate(ctx, p, symRoot)
		if err != nil {
			return "", err
		}
		if res != nil {
			content = res.Content
			contentSet = res.ContentSet
			return res.RealPath, nil
		}
		return "", nil
	}
	if tb.symlinkGuards {
		return tb.checkSymlink(ctx, p, probe), content, contentSet
	}
	_, _ = probe(ctx)
	return "", content, contentSet
}

func (tb *toolBuilder) replaceInOneCall(ctx context.Context, p, content string, maskAllowed bool) (*ReplaceFileAndCheckResult, error) {
	if tb.batch == nil || tb.config.OnAfterWrite != nil {
		return nil, nil
	}
	if tb.doRedact && !maskAllowed && AddedRedactionMask(content, "") != "" {
		return nil, nil
	}
	symRoot := ""
	if tb.symlinkGuards {
		symRoot = tb.root
	}
	res, err := tb.batch.ReplaceFileAndCheck(ctx, p, content, ParseCheckCommand(p), symRoot)
	if err != nil {
		if sandboxStillStarting(err) {
			return nil, nil
		}
		return nil, err
	}
	return res, nil
}

func (tb *toolBuilder) writeAndCheck(ctx context.Context, p, content string) (*ExecResult, error) {
	cmd := ParseCheckCommand(p)
	if tb.config.OnAfterWrite == nil && cmd != "" && tb.batch != nil {
		res, err := tb.batch.WriteFileAndCheck(ctx, p, content, cmd)
		if err != nil {
			return nil, err
		}
		if res != nil {
			return res, nil
		}
	}
	if err := tb.backend.WriteFile(ctx, p, content); err != nil {
		return nil, err
	}
	return nil, nil
}

func (tb *toolBuilder) syntaxErrorAfterWrite(ctx context.Context, p string, checked *ExecResult) (syntaxError string, sameMod string) {
	cmd := ParseCheckCommand(p)
	if cmd == "" {
		return "", ""
	}
	res := checked
	if res == nil {
		cwd := "/"
		if idx := strings.LastIndex(p, "/"); idx > 0 {
			cwd = p[:idx]
		}
		r, err := tb.backend.Run(ctx, cmd, &ExecOptions{Cwd: cwd, Timeout: 15_000})
		if err == nil {
			res = &r
		}
	}
	if res == nil {
		return "", ""
	}
	problem := ParseCheckProblem(*res)
	jsxInTS := ""
	if problem != "" && strings.HasSuffix(p, ".ts") && reJSXInTS.MatchString(problem) {
		jsxInTS = "\nThis looks like JSX in a `.ts` file: JSX only parses in a `.tsx` file — rename it (and its imports keep the `.js` extension)."
	}
	if problem != "" {
		syntaxError = fmt.Sprintf("The file no longer parses after this change — fix it before anything else, every build and test fails until it does:\n%s%s", problem, jsxInTS)
	}
	sameMod = SameModuleNote(p, res.Stdout)
	return syntaxError, sameMod
}

func (tb *toolBuilder) sanitizeOutput(s string) string {
	res := StripControlChars(s)
	if tb.doRedact {
		res = RedactSecrets(res)
	}
	return res
}

func (tb *toolBuilder) sanitizeFileContent(s, p string) string {
	res := StripControlChars(s)
	if tb.doRedact {
		if IsEnvFilePath(p) {
			res = RedactSecrets(res)
		} else {
			res = RedactSecretsInCode(res)
		}
	}
	return res
}

func redactionMaskError(p, mask string) string {
	return fmt.Sprintf(
		"Refused: the new content adds %s, which may be the tool output filter's placeholder rather than the original value. Use read_file (%s itself, or the source of the value) to recover the original. If the application intentionally defines this redaction literal, retry with intentional_redaction_placeholder: true.",
		mask, p,
	)
}

func binaryFileKind(p, content string) string {
	ext := strings.ToLower(strings.TrimPrefix(posixpath.Ext(p), "."))
	if binaryFileExtensions[ext] {
		return ext
	}
	runes := []rune(content)
	if len(runes) > binarySampleChars {
		runes = runes[:binarySampleChars]
	}
	replacements := 0
	for _, r := range runes {
		if r == 0 {
			return "binary data"
		}
		if r == utf8.RuneError {
			replacements++
		}
	}
	if len(runes) > 0 && replacements >= binaryMinReplacements && float64(replacements)/float64(len(runes)) >= binaryReplacementDensity {
		return "binary data"
	}
	return ""
}

func (tb *toolBuilder) probeFileSize(ctx context.Context, p string) (int, bool) {
	res, err := tb.backend.Run(ctx, "wc -c < "+ShellQuote(p), &ExecOptions{Timeout: 10_000})
	if err != nil || res.ExitCode != 0 {
		return 0, false
	}
	m := reTrailingDigits.FindStringSubmatch(res.Stdout)
	if m == nil {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return 0, false
	}
	return n, true
}

func (tb *toolBuilder) classifyEmptyRead(ctx context.Context, p, tool string) (content string, note string, errMsg string) {
	bytes, ok := tb.probeFileSize(ctx, p)
	if !ok {
		return "", "", fmt.Sprintf(
			"%s obtained NO CONTENT for %s, and could not confirm the file's size (the `wc -c %s` probe failed), so this may be a FAILED read rather than an empty file. Do NOT write or edit %s from memory or from the plan — that would overwrite a file you have never seen. Call read_file again, or run `cat %s` with exec_command, and only proceed once you actually have its contents.",
			tool, p, p, p, p,
		)
	}
	if bytes == 0 {
		return "", fmt.Sprintf("%s exists and is EMPTY (0 bytes) — that is the file's real content, not a failed read.", p), ""
	}
	if retry, err := tb.backend.ReadFile(ctx, p); err == nil && retry != "" {
		return retry, fmt.Sprintf("The first read of %s returned nothing; this content came from an immediate retry.", p), ""
	}
	return "", "", fmt.Sprintf(
		"%s obtained NO CONTENT for %s, but the file is %d bytes on disk — the read FAILED, this is not an empty file (a retry returned nothing either). Do NOT write or edit %s from memory or from the plan — that would overwrite a file you have never seen. Call read_file again, or run `cat %s` with exec_command, and only proceed once you actually have its contents.",
		tool, p, bytes, p, p,
	)
}

func computeFileDiff(oldContent *string, newContent string) map[string]any {
	if oldContent == nil {
		return map[string]any{"type": "created", "linesAdded": countFileLines(newContent), "linesRemoved": 0}
	}
	if *oldContent == newContent {
		return map[string]any{"type": "unchanged", "linesAdded": 0, "linesRemoved": 0}
	}
	ch := CountLineChanges(strings.Split(*oldContent, "\n"), strings.Split(newContent, "\n"))
	return map[string]any{"type": "modified", "linesAdded": ch.Added, "linesRemoved": ch.Removed}
}

func (tb *toolBuilder) listFilesResult(p string, entries []BackendDirEntry) map[string]any {
	list := make([]map[string]any, len(entries))
	for i, e := range entries {
		list[i] = map[string]any{"name": e.Name, "type": e.Type}
	}
	listing := map[string]any{"path": p, "entries": list}
	catalog := packageCatalogKind(p)
	raw, _ := json.Marshal(listing)
	if catalog == "" && len(raw) <= ToolResultChars {
		return listing
	}
	head := list
	if len(head) > listFilesHeadEntries {
		head = head[:listFilesHeadEntries]
	}
	cut := len(head) < len(entries)
	var note string
	switch catalog {
	case "molecule":
		cutClause := ""
		if cut {
			cutClause = fmt.Sprintf("; this listing is cut to %d names", len(head))
		}
		note = fmt.Sprintf("%d @molecule packages are installed here%s. %s.", len(entries), cutClause, moleculeCatalogPointer)
	case "packages":
		cutClause := ""
		if cut {
			cutClause = fmt.Sprintf("; this listing is cut to %d names", len(head))
		}
		note = fmt.Sprintf("This node_modules holds %d entries%s. %s.", len(entries), cutClause, moleculeCatalogPointer)
	default:
		cutClause := ""
		if cut {
			cutClause = fmt.Sprintf("; this listing is cut to %d", len(head))
		}
		note = fmt.Sprintf("This directory holds %d entries%s. Narrow it with find_files (by path pattern) or search_files (by content), or list a subdirectory.", len(entries), cutClause)
	}
	return map[string]any{"path": p, "count": len(entries), "entries": head, "note": note}
}

func (tb *toolBuilder) listFiles(ctx context.Context, input map[string]any) (any, error) {
	p, err := tb.resolve(inputString(input, "path"), "file")
	if err != nil {
		return nil, err
	}
	if symErr := tb.checkSymlink(ctx, p, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	entries, err := tb.backend.ReadDir(ctx, p)
	if err != nil {
		msg := err.Error()
		if reListNotFoundMsg.MatchString(msg) {
			parent := posixpath.Dir(p)
			if parent == "" || parent == "." {
				parent = "/"
			}
			siblings, pErr := tb.backend.ReadDir(ctx, parent)
			if pErr == nil {
				limit := min(len(siblings), 40)
				names := make([]string, limit)
				for i := 0; i < limit; i++ {
					suffix := ""
					if siblings[i].Type == "directory" {
						suffix = "/"
					}
					names[i] = siblings[i].Name + suffix
				}
				listed := "(nothing)"
				if len(names) > 0 {
					listed = strings.Join(names, ", ")
				}
				more := ""
				if len(siblings) > 40 {
					more = ", …"
				}
				return map[string]any{"error": fmt.Sprintf("No such directory: %s. %s contains: %s%s.", p, parent, listed, more)}, nil
			}
			return map[string]any{"error": fmt.Sprintf("No such directory: %s (and %s does not exist either).", p, parent)}, nil
		}
		return map[string]any{"error": fmt.Sprintf("Failed to list %s: %s", p, msg)}, nil
	}
	return tb.listFilesResult(p, entries), nil
}

func (tb *toolBuilder) readOneFile(ctx context.Context, rawPath any, offset, limit *float64, ceiling int) (map[string]any, error) {
	maxChars := ceiling
	if maxChars <= 0 {
		maxChars = MaxReadReturnChars
	}
	if argErr := PathArgError(rawPath, "read_file"); argErr != "" {
		return map[string]any{"error": argErr}, nil
	}
	p, err := tb.resolve(rawPath.(string), "file")
	if err != nil {
		return nil, err
	}
	if symErr := tb.checkSymlink(ctx, p, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	distNote := MoleculeDistReadNote(p)
	noted := func(r map[string]any) map[string]any {
		if distNote != "" {
			r["distNote"] = distNote
		}
		return r
	}
	content, err := tb.backend.ReadFile(ctx, p)
	if err != nil {
		rawMsg := err.Error()
		prefix := fmt.Sprintf("Failed to read %s: ", p)
		msg := strings.TrimPrefix(rawMsg, prefix)
		if DirectoryReadHint(msg, p) != "" {
			if entries, dErr := tb.backend.ReadDir(ctx, p); dErr == nil {
				list := make([]map[string]any, len(entries))
				for i, e := range entries {
					list[i] = map[string]any{"name": e.Name, "type": e.Type}
				}
				return map[string]any{
					"path":        p,
					"isDirectory": true,
					"note":        fmt.Sprintf("%s is a directory, not a file — returning its contents. read_file a specific entry inside it to see that file's content.", p),
					"entries":     list,
				}, nil
			}
		}
		notFound := reNotFoundMsg.MatchString(msg)
		if m := reMoleculeNodeModulesPkg.FindStringSubmatch(p); m != nil && notFound {
			return map[string]any{
				"error": fmt.Sprintf("No such file: %s. Read %s's documentation with read_molecule_doc(%q) instead of looking for it in node_modules.", p, m[1], m[1]),
			}, nil
		}
		if notFound {
			parent := posixpath.Dir(p)
			if parent == "" || parent == "." {
				parent = "/"
			}
			listing := ""
			if entries, pErr := tb.backend.ReadDir(ctx, parent); pErr == nil {
				if len(entries) > 0 {
					lim := min(len(entries), 40)
					names := make([]string, lim)
					for i := 0; i < lim; i++ {
						suffix := ""
						if entries[i].Type == "directory" {
							suffix = "/"
						}
						names[i] = entries[i].Name + suffix
					}
					more := ""
					if len(entries) > 40 {
						more = ", …"
					}
					listing = fmt.Sprintf("The directory %s exists and contains: %s%s.", parent, strings.Join(names, ", "), more)
				} else {
					listing = fmt.Sprintf("The directory %s exists but is EMPTY.", parent)
				}
			} else {
				listing = fmt.Sprintf("The directory %s does not exist either.", parent)
			}
			return map[string]any{
				"error": fmt.Sprintf("No such file: %s. %s Read one of the real entries (or use find_files) — do not guess paths.", p, listing),
			}, nil
		}
		if hint := DirectoryReadHint(msg, p); hint != "" {
			return map[string]any{"error": hint}, nil
		}
		return map[string]any{"error": fmt.Sprintf("Failed to read %s: %s", p, msg)}, nil
	}

	if content == "" {
		verdictContent, verdictNote, verdictErr := tb.classifyEmptyRead(ctx, p, "read_file")
		if verdictErr != "" {
			return map[string]any{"error": verdictErr}, nil
		}
		res := map[string]any{
			"path":    p,
			"content": tb.sanitizeFileContent(verdictContent, p),
		}
		if verdictContent == "" {
			res["empty"] = true
		}
		if verdictNote != "" {
			res["note"] = verdictNote
		}
		return noted(res), nil
	}
	if binaryKind := binaryFileKind(p, content); binaryKind != "" {
		bytes, ok := tb.probeFileSize(ctx, p)
		if !ok {
			bytes = len(content)
		}
		kb := max(1, int(math.Round(float64(bytes)/1024)))
		return map[string]any{
			"error": fmt.Sprintf(
				"%s is a binary file (%s, %d KB). read_file returns text only — to look at a page use screenshot_preview; to inspect an image you produced, measure it in a script and print the numbers (its size, pixel counts).",
				p, binaryKind, kb,
			),
		}, nil
	}
	if len(content) > MaxReadSize {
		return map[string]any{
			"error": fmt.Sprintf("File too large (%dKB). Maximum is %dMB.", int(math.Round(float64(len(content))/1024)), MaxReadSize/1024/1024),
		}, nil
	}
	reqWindow := SliceLines(content, offset, limit)
	if reqWindow == nil && len(content) > MaxHTMLInlineChars && tb.config.OutlineLargeHTML != nil && tb.config.OutlineLargeHTML() {
		if outline := HTMLOutline(content, p); outline != "" {
			totalLines := len(strings.Split(content, "\n"))
			bridge := ""
			if reMolBridgeComment.MatchString(content) {
				bridge = " The `mol:*-bridge` scripts the IDE injects belong to the platform, not to the app: leave them as they are."
			}
			return noted(map[string]any{
				"path":       p,
				"content":    tb.sanitizeFileContent(outline, p),
				"outline":    true,
				"bytes":      len(content),
				"totalLines": totalLines,
				"note": fmt.Sprintf(
					"Outlined, not returned whole: a %d KB HTML document is its tags plus a lot of plumbing, and the tags are what matter. The whole file is ONE call — read_file {path, offset: 1, limit: %d} — and any line range works the same way.%s",
					int(math.Round(float64(len(content))/1024)), totalLines, bridge,
				),
			}), nil
		}
	}

	effOffset, effLimit := offset, limit
	if reqWindow == nil && SerializedChars(content) > maxChars {
		one := 1.0
		lim := float64(LinesWithinSerialized(content, maxChars))
		effOffset = &one
		effLimit = &lim
	}

	tb.readStateMu.Lock()
	pagedBefore := false
	if reqWindow != nil && reqWindow.Truncated {
		pagedBefore = tb.windowedReads[p]
		tb.windowedReads[p] = true
	}
	sentWhole := tb.wholeReturned[p] == content
	if reqWindow != nil && reqWindow.Truncated && pagedBefore && !sentWhole && SerializedChars(content) <= min(SmallFileWholeChars, maxChars) {
		tb.wholeReturned[p] = content
		tb.readStateMu.Unlock()
		return noted(map[string]any{
			"path":       p,
			"content":    tb.sanitizeFileContent(content, p),
			"offset":     1,
			"lines":      reqWindow.TotalLines,
			"totalLines": reqWindow.TotalLines,
			"note": fmt.Sprintf(
				"The whole file is returned (%d KB, %d lines): a file this small fits in one call, so it is not paged.",
				int(math.Round(float64(len(content))/1024)), reqWindow.TotalLines,
			),
		}), nil
	}
	tb.readStateMu.Unlock()

	windowed := SliceLines(content, effOffset, effLimit)
	if windowed != nil {
		res := map[string]any{
			"path":       p,
			"content":    tb.sanitizeFileContent(windowed.Text, p),
			"offset":     windowed.Offset,
			"lines":      windowed.Lines,
			"totalLines": windowed.TotalLines,
		}
		if windowed.Truncated {
			res["truncated"] = true
			if sentWhole {
				res["note"] = fmt.Sprintf(
					"Lines %d-%d of %d; the whole file, unchanged, was returned earlier in this conversation.",
					windowed.Offset, windowed.Offset+windowed.Lines-1, windowed.TotalLines,
				)
			} else if SerializedChars(content) <= MaxReadReturnChars {
				res["note"] = fmt.Sprintf(
					"Lines %d-%d of %d. The whole file is %d KB and fits in ONE call — read it again with no offset/limit instead of paging.",
					windowed.Offset, windowed.Offset+windowed.Lines-1, windowed.TotalLines,
					int(math.Round(float64(len(content))/1024)),
				)
			} else {
				res["note"] = fmt.Sprintf(
					"Lines %d-%d of %d. Next window: offset %d, limit %d.",
					windowed.Offset, windowed.Offset+windowed.Lines-1, windowed.TotalLines,
					windowed.Offset+windowed.Lines, windowed.Lines,
				)
			}
		}
		return noted(res), nil
	}
	return noted(map[string]any{
		"path":    p,
		"content": tb.sanitizeFileContent(content, p),
	}), nil
}

func (tb *toolBuilder) readFile(ctx context.Context, input map[string]any) (any, error) {
	if emptyErr := EmptyCallError(input, "read_file"); emptyErr != "" {
		return map[string]any{"error": emptyErr}, nil
	}
	offset := inputFloatPtr(input, "offset")
	limit := inputFloatPtr(input, "limit")
	if rawPaths, ok := input["paths"].([]any); ok {
		var requested []string
		for _, p := range rawPaths {
			if p == nil {
				continue
			}
			s := fmt.Sprint(p)
			if s != "" {
				requested = append(requested, s)
			}
		}
		if len(requested) == 0 {
			return map[string]any{
				"error": `read_file got an empty "paths" array. Pass "path" for one file, or "paths" with at least one path for several.`,
			}, nil
		}
		type missingEntry struct {
			path   string
			reason string
		}
		var files []map[string]any
		var notReturned []missingEntry
		explicitWindow := offset != nil || limit != nil
		addMissing := func(reqPath, reason string) error {
			resolved, err := tb.resolve(reqPath, "file")
			if err != nil {
				return err
			}
			notReturned = append(notReturned, missingEntry{path: resolved, reason: reason})
			return nil
		}
		for idx, reqPath := range requested {
			if idx >= MaxBatchReadFiles {
				if err := addMissing(reqPath, "count"); err != nil {
					return nil, err
				}
				continue
			}
			filesJSON, _ := json.Marshal(files)
			room := MaxReadCallChars - len(filesJSON) - ReadResultEnvelopeChars
			if room <= 0 {
				if err := addMissing(reqPath, "budget"); err != nil {
					return nil, err
				}
				continue
			}
			one, err := tb.readOneFile(ctx, reqPath, offset, limit, room)
			if err != nil {
				return nil, err
			}
			trunc, _ := one["truncated"].(bool)
			if trunc && !explicitWindow && len(files) > 0 {
				if err := addMissing(reqPath, "budget"); err != nil {
					return nil, err
				}
				continue
			}
			files = append(files, one)
		}
		entryError := func(reason string) string {
			if reason == "count" {
				return fmt.Sprintf("not returned: one read_file call returns at most %d files. Read this file in its own read_file call.", MaxBatchReadFiles)
			}
			return fmt.Sprintf("not returned: this call goes in order and has reached the %d KB one read_file result carries. Read this file in its own read_file call.", int(math.Round(float64(MaxReadCallChars)/1024)))
		}
		build := func(returned []map[string]any) map[string]any {
			returnedChars := 0
			windowed := 0
			for _, f := range returned {
				if s, ok := f["content"].(string); ok {
					returnedChars += len(s)
				}
				if tr, _ := f["truncated"].(bool); tr {
					windowed++
				}
			}
			size := fmt.Sprintf("%d KB of the %d KB one read_file result carries",
				int(math.Round(float64(returnedChars)/1024)),
				int(math.Round(float64(MaxReadCallChars)/1024)),
			)
			all := make([]map[string]any, 0, len(returned)+len(notReturned))
			all = append(all, returned...)
			missingPaths := make([]string, len(notReturned))
			for i, m := range notReturned {
				all = append(all, map[string]any{"path": m.path, "error": entryError(m.reason)})
				missingPaths[i] = m.path
			}
			out := map[string]any{"files": all}
			if len(notReturned) > 0 {
				lead := fmt.Sprintf("Returned whole: %d of %d files (%s). ", len(returned), len(requested), size)
				if windowed > 0 {
					lead = fmt.Sprintf("Returned %d of %d files (%s); the %d marked truncated is a first window — its own note names the next one. ", len(returned), len(requested), size, windowed)
				}
				out["note"] = lead + "Not returned — read these next, in this order, in further read_file calls: " + strings.Join(missingPaths, ", ") + "."
			}
			return out
		}
		result := build(files)
		for len(notReturned) > 0 && len(files) > 0 {
			encoded, _ := json.Marshal(result)
			if len(encoded) <= MaxReadCallChars {
				break
			}
			last := files[len(files)-1]
			files = files[:len(files)-1]
			notReturned = append([]missingEntry{{path: fmt.Sprint(last["path"]), reason: "budget"}}, notReturned...)
			result = build(files)
		}
		return result, nil
	}
	return tb.readOneFile(ctx, input["path"], offset, limit, 0)
}

func (tb *toolBuilder) writeFile(ctx context.Context, input map[string]any) (any, error) {
	if emptyErr := EmptyCallError(input, "write_file"); emptyErr != "" {
		return map[string]any{"error": emptyErr}, nil
	}
	if argErr := PathArgError(input["path"], "write_file"); argErr != "" {
		return map[string]any{"error": argErr}, nil
	}
	p, err := tb.resolveWrite(ctx, input["path"].(string))
	if err != nil {
		return nil, err
	}
	content, ok := input["content"].(string)
	if !ok {
		return map[string]any{"error": MissingParamError(normalizableSchemaFromTool("write_file", ToolSchemas()["write_file"].Parameters), input, []string{"content"})}, nil
	}
	if len(content) > MaxWriteSize {
		return map[string]any{
			"error": fmt.Sprintf("Content too large (%dKB). Maximum is %dMB.", int(math.Round(float64(len(content))/1024)), MaxWriteSize/1024/1024),
		}, nil
	}
	maskAllowed, _ := input["intentional_redaction_placeholder"].(bool)
	oneCall, err := tb.replaceInOneCall(ctx, p, content, maskAllowed)
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to write %s: %s", p, err.Error())}, nil
	}
	if oneCall != nil && oneCall.Refused {
		return map[string]any{"error": outsideWorkspaceError}, nil
	}
	var beforeErr string
	var beforeContent *string
	var beforeContentSet bool
	if oneCall == nil {
		beforeErr, beforeContent, beforeContentSet = tb.readBeforeWrite(ctx, p)
	}
	if beforeErr != "" {
		return map[string]any{"error": beforeErr}, nil
	}

	var oldContent *string
	if oneCall != nil {
		oldContent = oneCall.OldContent
	} else if beforeContentSet {
		oldContent = beforeContent
	} else if existing, rErr := tb.backend.ReadFile(ctx, p); rErr == nil {
		oldContent = &existing
	}

	if oneCall == nil && tb.doRedact && !maskAllowed {
		prev := ""
		if oldContent != nil {
			prev = *oldContent
		}
		if mask := AddedRedactionMask(content, prev); mask != "" {
			return map[string]any{"error": redactionMaskError(p, mask)}, nil
		}
	}
	if tb.config.OnFileDiff != nil {
		tb.config.OnFileDiff(FileDiffEvent{Path: p, OldContent: oldContent, NewContent: content})
	}
	var checked *ExecResult
	if oneCall != nil {
		checked = oneCall.Check
	} else {
		checked, err = tb.writeAndCheck(ctx, p, content)
		if err != nil {
			return map[string]any{"error": fmt.Sprintf("Failed to write %s: %s", p, err.Error())}, nil
		}
	}
	if tb.config.OnAfterWrite != nil {
		_ = tb.config.OnAfterWrite(ctx, p)
	}
	finalContent := content
	if tb.config.OnAfterWrite != nil {
		if reread, rErr := tb.backend.ReadFile(ctx, p); rErr == nil {
			finalContent = reread
		}
	}
	diff := computeFileDiff(oldContent, finalContent)
	if tb.config.OnFileChange != nil {
		evType := "modified"
		if oldContent == nil {
			evType = "created"
		}
		tb.config.OnFileChange(FileChangeEvent{Type: evType, Path: p})
	}
	res := map[string]any{
		"path":       p,
		"ok":         true,
		"diff":       diff,
		"totalLines": countFileLines(finalContent),
	}
	if echo := renderSmallFile(finalContent); echo != "" {
		res["excerpt"] = tb.sanitizeFileContent(echo, p)
	}
	if syntaxErr, sameMod := tb.syntaxErrorAfterWrite(ctx, p, checked); syntaxErr != "" || sameMod != "" {
		if syntaxErr != "" {
			res["syntaxError"] = syntaxErr
		}
		if sameMod != "" {
			res["sameModuleNote"] = sameMod
		}
	}
	return res, nil
}

type editReplacement struct {
	oldString   any
	newString   any
	replaceAll  bool
	hasOldStr   bool
	hasNewStr   bool
	oldStrValue string
	newStrValue string
}

func (tb *toolBuilder) editFile(ctx context.Context, input map[string]any) (any, error) {
	if emptyErr := EmptyCallError(input, "edit_file"); emptyErr != "" {
		return map[string]any{"error": emptyErr}, nil
	}
	if argErr := PathArgError(input["path"], "edit_file"); argErr != "" {
		return map[string]any{"error": argErr}, nil
	}
	rawBatch, isBatchSlice := input["replacements"].([]any)
	hasBatch := isBatchSlice && len(rawBatch) > 0
	_, hasOldTop := input["old_string"]
	_, hasNewTop := input["new_string"]
	if hasBatch && (hasOldTop || hasNewTop) {
		head := ""
		if s, ok := input["old_string"].(string); ok {
			first := strings.TrimSpace(strings.SplitN(s, "\n", 2)[0])
			if len(first) > 80 {
				first = first[:80]
			}
			head = first
		}
		headClause := ""
		if head != "" {
			headClause = fmt.Sprintf(` (the top-level edit starts "%s")`, head)
		}
		return map[string]any{
			"error": "Nothing changed: edit_file received both edit formats" + headClause +
				". Put EVERY edit, including the top-level old_string/new_string pair, in replacements, in the intended order — or send only the top-level pair with no replacements array. Never mix the two.",
		}, nil
	}

	p, err := tb.resolveWrite(ctx, input["path"].(string))
	if err != nil {
		return nil, err
	}

	var replacements []editReplacement
	if hasBatch {
		for _, item := range rawBatch {
			m, _ := item.(map[string]any)
			var rep editReplacement
			if m != nil {
				rep.oldString = m["old_string"]
				rep.newString = m["new_string"]
				rep.oldStrValue, rep.hasOldStr = rep.oldString.(string)
				rep.newStrValue, rep.hasNewStr = rep.newString.(string)
				ra1, _ := m["replace_all"].(bool)
				ra2, _ := m["replaceAll"].(bool)
				rep.replaceAll = ra1 || ra2
			}
			replacements = append(replacements, rep)
		}
	} else {
		oldStr, okOld := input["old_string"].(string)
		newStr, okNew := input["new_string"].(string)
		if okOld && okNew {
			ra, _ := input["replace_all"].(bool)
			replacements = []editReplacement{{
				oldString:   oldStr,
				newString:   newStr,
				replaceAll:  ra,
				hasOldStr:   true,
				hasNewStr:   true,
				oldStrValue: oldStr,
				newStrValue: newStr,
			}}
		}
	}
	if len(replacements) == 0 {
		return map[string]any{
			"error": "No replacements provided. Use { replacements: [{ old_string, new_string }] } or { old_string, new_string }.",
		}, nil
	}

	beforeErr, beforeContent, beforeContentSet := tb.readBeforeWrite(ctx, p)
	if beforeErr != "" {
		return map[string]any{"error": beforeErr}, nil
	}
	var content string
	if beforeContentSet && beforeContent != nil {
		content = *beforeContent
	} else {
		content, err = tb.backend.ReadFile(ctx, p)
		if err != nil {
			return map[string]any{"error": fmt.Sprintf("Failed to edit %s: %s", p, err.Error())}, nil
		}
	}
	if content == "" {
		vc, _, ve := tb.classifyEmptyRead(ctx, p, "edit_file")
		if ve != "" {
			return map[string]any{"error": ve}, nil
		}
		content = vc
	}
	oldContent := content
	alreadyApplied := 0
	type skippedRep struct {
		position int
		shape    string
	}
	var skipped []skippedRep
	var failures []replacementFailure
	var spans []charSpan
	maskAllowed, _ := input["intentional_redaction_placeholder"].(bool)

	startOf := func(text string) string {
		first := strings.TrimSpace(strings.SplitN(text, "\n", 2)[0])
		if len(first) > 80 {
			return first[:80]
		}
		return first
	}
	jsTypeOf := func(v any) string {
		if v == nil {
			return "undefined"
		}
		switch v.(type) {
		case string:
			return "string"
		case bool:
			return "boolean"
		case float64, int, int64:
			return "number"
		default:
			return "object"
		}
	}
	boundaryOnly := func(oldText, newText string) string {
		oldBody := strings.TrimSuffix(strings.TrimSuffix(oldText, "\n"), "\r")
		if newText != "" && oldBody != oldText && newText == oldBody {
			return "removed"
		}
		if !strings.HasSuffix(oldText, "\n") && newText == oldText+"\n" {
			return "added"
		}
		return ""
	}
	normalizeWS := func(s string) string {
		return strings.TrimSpace(reWhitespaceCollapse.ReplaceAllString(s, " "))
	}
	visibleWS := func(l string) string {
		return strings.ReplaceAll(strings.ReplaceAll(l, " ", "·"), "\t", "⇥")
	}

	for idx, rep := range replacements {
		if !rep.hasOldStr || rep.oldStrValue == "" || !rep.hasNewStr {
			oldDesc := jsTypeOf(rep.oldString)
			if rep.hasOldStr && rep.oldStrValue == "" {
				oldDesc = "empty"
			}
			failures = append(failures, replacementFailure{
				index:   idx + 1,
				start:   startOf(rep.oldStrValue),
				message: fmt.Sprintf(`each replacement needs a non-empty string old_string and a string new_string (got old_string: %s, new_string: %s). To delete text, pass new_string: "".`, oldDesc, jsTypeOf(rep.newString)),
			})
			continue
		}
		oldString := rep.oldStrValue
		newString := rep.newStrValue
		if tb.doRedact && !maskAllowed {
			if mask := AddedRedactionMask(newString, oldString); mask != "" {
				failures = append(failures, replacementFailure{
					index:   idx + 1,
					start:   startOf(oldString),
					message: redactionMaskError(p, mask),
				})
				continue
			}
		}
		count := strings.Count(content, oldString)
		if count == 0 && newString != oldString && len(strings.TrimSpace(newString)) >= 20 && strings.Count(content, newString) == 1 {
			alreadyApplied++
			continue
		}
		if count == 0 {
			if strings.Contains(oldString, `\n`) {
				failures = append(failures, replacementFailure{
					index:   idx + 1,
					start:   startOf(oldString),
					message: fmt.Sprintf(`old_string not found in %s (hint: old_string contains literal "\n" — use actual newlines in JSON strings, not escaped \n)`, p),
				})
				continue
			}
			if fuzzy, ok := WhitespaceTolerantReplace(content, oldString, newString); ok {
				spans = addChangeSpan(spans, content, fuzzy)
				content = fuzzy
				continue
			}
			normOld := normalizeWS(oldString)
			if normOld != "" && strings.Contains(normalizeWS(content), normOld) {
				failures = append(failures, replacementFailure{
					index:   idx + 1,
					start:   startOf(oldString),
					message: fmt.Sprintf("old_string not found in %s — a match exists but whitespace/indentation differs and is not unique enough to apply automatically. Re-read the file and copy the exact text (tabs vs spaces, trailing spaces, blank lines must match), or include more surrounding context.", p),
				})
				continue
			}
			fileLines := strings.Split(content, "\n")
			showSnippet := func(lineIdx int) string {
				start := max(0, lineIdx-3)
				end := min(len(fileLines), lineIdx+8)
				var rows []string
				for i := start; i < end; i++ {
					rows = append(rows, fmt.Sprintf("%d: %s", i+1, fileLines[i]))
				}
				return fmt.Sprintf("old_string not found in %s. The file's ACTUAL content near your target (copy the exact text from here):\n%s", p, strings.Join(rows, "\n"))
			}

			imported := ""
			if m := reImportBlockDouble.FindStringSubmatch(oldString); m != nil {
				imported = m[1]
			} else if m := reImportBlockSingle.FindStringSubmatch(oldString); m != nil {
				imported = m[1]
			}
			if imported != "" {
				at := -1
				for i, l := range fileLines {
					if strings.Contains(l, "'"+imported+"'") || strings.Contains(l, `"`+imported+`"`) {
						at = i
						break
					}
				}
				if at >= 0 {
					start := at
					for start > 0 && !reImportStmtStart.MatchString(fileLines[start]) {
						start--
					}
					var rows []string
					for i := start; i <= at; i++ {
						rows = append(rows, fmt.Sprintf("%d: %s", i+1, fileLines[i]))
					}
					failures = append(failures, replacementFailure{
						index: idx + 1,
						start: startOf(oldString),
						message: fmt.Sprintf(
							"old_string not found in %s: it is an import block, and the linter's import sort decides its order, so do not rebuild it. The file's import from '%s' reads:\n%s\nEdit one line of it, or add your import as a new line and let the linter sort it.",
							p, imported, strings.Join(rows, "\n"),
						),
					})
					continue
				}
			}

			oldLines := strings.Split(oldString, "\n")
			seenDist := make(map[string]bool)
			var distinctiveLines []string
			for _, l := range oldLines {
				t := strings.TrimSpace(l)
				if len(t) >= 8 && !seenDist[t] {
					seenDist[t] = true
					distinctiveLines = append(distinctiveLines, t)
				}
			}
			// Sort longest first (stable)
			for i := 0; i < len(distinctiveLines); i++ {
				for j := i + 1; j < len(distinctiveLines); j++ {
					if len(distinctiveLines[j]) > len(distinctiveLines[i]) {
						distinctiveLines[i], distinctiveLines[j] = distinctiveLines[j], distinctiveLines[i]
					}
				}
			}

			showDivergence := func(base, k int) string {
				expected := oldLines[k]
				actual := "(end of file)"
				if base+k < len(fileLines) {
					actual = fileLines[base+k]
				}
				wsOnly := reWhitespaceCollapse.ReplaceAllString(expected, "") == reWhitespaceCollapse.ReplaceAllString(actual, "")
				col := 0
				for col < len(expected) && col < len(actual) && expected[col] == actual[col] {
					col++
				}
				howFar := ""
				if wsOnly {
					howFar = " (whitespace only — · is a space, ⇥ a tab)"
				} else if col > 0 {
					howFar = fmt.Sprintf(" (first character difference at column %d)", col+1)
				}
				start := max(0, base+k-2)
				end := min(len(fileLines), base+k+6)
				var rows []string
				for i := start; i < end; i++ {
					rows = append(rows, fmt.Sprintf("%d: %s", i+1, fileLines[i]))
				}
				shownExp, shownAct := expected, actual
				if wsOnly {
					shownExp, shownAct = visibleWS(expected), visibleWS(actual)
				}
				return fmt.Sprintf(
					"old_string not found in %s — it matches the file through line %d, then diverges at your line %d of %d%s.\nYour old_string line %d: %s\nThe file's line %d: %s\nThe file's ACTUAL content near your target (copy the exact text from here):\n%s",
					p, base+k, k+1, len(oldLines), howFar, k+1, shownExp, base+k+1, shownAct, strings.Join(rows, "\n"),
				)
			}

			bestBase, bestK := -1, 0
			firstUniqueHit := -1
			for _, anchor := range distinctiveLines {
				var hits []int
				for i, l := range fileLines {
					if strings.Contains(l, anchor) {
						hits = append(hits, i)
					}
				}
				if len(hits) != 1 {
					continue
				}
				if firstUniqueHit == -1 {
					firstUniqueHit = hits[0]
				}
				oldIdx := -1
				for i, l := range oldLines {
					if strings.TrimSpace(l) == anchor {
						oldIdx = i
						break
					}
				}
				base := hits[0] - oldIdx
				if base < 0 {
					continue
				}
				k := 0
				for k < len(oldLines) && base+k < len(fileLines) && fileLines[base+k] == oldLines[k] {
					k++
				}
				if k > 0 && k < len(oldLines) && (bestBase == -1 || k > bestK) {
					bestBase, bestK = base, k
				}
			}
			if bestBase >= 0 {
				failures = append(failures, replacementFailure{index: idx + 1, start: startOf(oldString), message: showDivergence(bestBase, bestK)})
				continue
			}
			if firstUniqueHit >= 0 {
				failures = append(failures, replacementFailure{index: idx + 1, start: startOf(oldString), message: showSnippet(firstUniqueHit)})
				continue
			}
			firstLine := ""
			for _, l := range oldLines {
				if t := strings.TrimSpace(l); t != "" {
					firstLine = t
					break
				}
			}
			if firstLine != "" {
				foundIdx := -1
				for i, l := range fileLines {
					if strings.Contains(l, firstLine) {
						foundIdx = i
						break
					}
				}
				if foundIdx >= 0 {
					failures = append(failures, replacementFailure{index: idx + 1, start: startOf(oldString), message: showSnippet(foundIdx)})
					continue
				}
			}
			anchorsPresent := false
			for _, anchor := range distinctiveLines {
				for _, l := range fileLines {
					if strings.Contains(l, anchor) {
						anchorsPresent = true
						break
					}
				}
				if anchorsPresent {
					break
				}
			}
			msg := fmt.Sprintf("old_string not found in %s. Parts of it ARE in the file but no single line is distinctive enough to locate the target. read_file the region you mean and copy old_string verbatim from what it returns — including indentation — or include more surrounding context to make it unique.", p)
			if !anchorsPresent {
				msg = fmt.Sprintf("old_string not found in %s — and NONE of its lines appear anywhere in that file, so this is not a whitespace problem. Either the edit was already applied, or this is the wrong file. read_file it and look before trying again; do not retry the same old_string.", p)
			}
			failures = append(failures, replacementFailure{index: idx + 1, start: startOf(oldString), message: msg})
			continue
		}
		if count > 1 && rep.replaceAll {
			replaced := strings.ReplaceAll(content, oldString, newString)
			spans = addChangeSpan(spans, content, replaced)
			content = replaced
			continue
		}
		if count > 1 {
			var lines []string
			pos := 0
			for len(lines) < 10 {
				at := strings.Index(content[pos:], oldString)
				if at < 0 {
					break
				}
				absAt := pos + at
				lines = append(lines, strconv.Itoa(strings.Count(content[:absAt], "\n")+1))
				pos = absAt + 1
			}
			more := ""
			if count > len(lines) {
				more = ", …"
			}
			failures = append(failures, replacementFailure{
				index:   idx + 1,
				start:   startOf(oldString),
				message: fmt.Sprintf("old_string found %d times in %s (starting at lines %s%s) — must be unique. Include more surrounding context from the one you mean, or set replace_all: true on this replacement to change every occurrence.", count, p, strings.Join(lines, ", "), more),
			})
			continue
		}
		at := strings.Index(content, oldString)
		boundary := boundaryOnly(oldString, newString)
		afterIdx := at + len(oldString)
		if boundary != "" && afterIdx < len(content) && content[afterIdx] != '\n' {
			skipped = append(skipped, skippedRep{position: idx + 1, shape: boundary})
			continue
		}
		spliced := content[:at] + newString + content[afterIdx:]
		spans = addChangeSpan(spans, content, spliced)
		content = spliced
	}

	if len(failures) > 0 {
		return map[string]any{"error": batchFailureError(p, len(replacements), failures)}, nil
	}

	skippedNote := ""
	if len(skipped) > 0 {
		lines := make([]string, len(skipped))
		for i, s := range skipped {
			if s.shape == "removed" {
				lines[i] = fmt.Sprintf("replacement %d was skipped, nothing was changed for it: its new_string is its old_string minus the trailing newline, so the only thing it changes is the line break between that text and the line after it — applying it would run the two lines together. To join two lines on purpose, include the next line in old_string.", s.position)
			} else {
				lines[i] = fmt.Sprintf("replacement %d was skipped, nothing was changed for it: its new_string is its old_string plus a trailing newline, so the only thing it changes is the line break after that text — applying it would move the rest of that line down. To split a line on purpose, include the text that follows it in old_string.", s.position)
			}
		}
		skippedNote = strings.Join(lines, "\n")
	}
	alreadyNote := ""
	if alreadyApplied > 0 {
		verb, pron := "were", "them"
		if alreadyApplied == 1 {
			verb, pron = "was", "it"
		}
		alreadyNote = fmt.Sprintf("%d of these edits %s already in the file (its new_string is there and its old_string is not) — nothing to do for %s.", alreadyApplied, verb, pron)
	}
	if content == oldContent {
		identical := 0
		for _, r := range replacements {
			if r.hasOldStr && r.hasNewStr && r.oldStrValue == r.newStrValue {
				identical++
			}
		}
		note := alreadyNote
		if note == "" {
			if identical > 0 {
				phrase := fmt.Sprintf("%d replacements’ new_string are", identical)
				if identical == 1 {
					phrase = "the replacement’s new_string is"
				}
				note = fmt.Sprintf("Nothing changed: %s identical to old_string, so the file is exactly as it was. Write the text you want in new_string.", phrase)
			} else {
				note = "Nothing changed: the file is exactly as it was."
			}
		}
		if skippedNote != "" {
			note = skippedNote
		}
		res := map[string]any{
			"path":                p,
			"ok":                  true,
			"replacementsApplied": 0,
			"alreadyApplied":      alreadyApplied,
			"note":                note,
		}
		if skippedNote != "" {
			res["skippedNote"] = skippedNote
		}
		return res, nil
	}

	if tb.config.OnFileDiff != nil {
		oldCopy := oldContent
		tb.config.OnFileDiff(FileDiffEvent{Path: p, OldContent: &oldCopy, NewContent: content})
	}
	checked, err := tb.writeAndCheck(ctx, p, content)
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to edit %s: %s", p, err.Error())}, nil
	}
	if tb.config.OnAfterWrite != nil {
		_ = tb.config.OnAfterWrite(ctx, p)
	}
	if tb.config.OnFileChange != nil {
		tb.config.OnFileChange(FileChangeEvent{Type: "modified", Path: p})
	}
	finalContent := content
	if tb.config.OnAfterWrite != nil {
		if reread, rErr := tb.backend.ReadFile(ctx, p); rErr == nil && reread != "" && reread != content {
			finalContent = reread
			if whole, changed := changedSpan(oldContent, reread); changed {
				spans = []charSpan{whole}
			} else {
				spans = nil
			}
		}
	}
	excerpt := renderEditExcerpt(finalContent, spans)
	refusedSet := make(map[int]bool, len(skipped))
	for _, s := range skipped {
		refusedSet[s.position] = true
	}
	type droppedRep struct {
		position int
		newStr   string
	}
	var dropped []droppedRep
	for i, r := range replacements {
		pos := i + 1
		if !refusedSet[pos] && r.hasOldStr && r.hasNewStr && strings.HasSuffix(r.oldStrValue, "\n") && r.newStrValue != "" && !strings.HasSuffix(r.newStrValue, "\n") {
			dropped = append(dropped, droppedRep{position: pos, newStr: r.newStrValue})
		}
	}
	syntaxErr, sameMod := tb.syntaxErrorAfterWrite(ctx, p, checked)
	var located []FusedLineResult
	for _, d := range dropped {
		if fl := FusedLine(finalContent, d.newStr); fl != nil {
			located = append(located, *fl)
		}
	}
	fusedNote := ""
	if syntaxErr != "" && len(located) > 0 {
		which := ""
		if len(dropped) == 1 {
			which = fmt.Sprintf("replacement %d", dropped[0].position)
		} else {
			nums := make([]string, len(dropped))
			for i, d := range dropped {
				nums[i] = strconv.Itoa(d.position)
			}
			which = "replacements " + strings.Join(nums, ", ")
		}
		lim := min(len(located), 3)
		shownLines := make([]string, lim)
		for i := 0; i < lim; i++ {
			txt := located[i].Text
			if cut, tr := runeSliceMax(txt, 200); tr {
				txt = cut + "…"
			}
			shownLines[i] = fmt.Sprintf("  %d: %s", located[i].Line, txt)
		}
		omittedClause := ""
		if len(located) > lim {
			omittedClause = fmt.Sprintf("\n  (%d more joined line(s) — read_file %s)", len(located)-lim, p)
		}
		fusedNote = fmt.Sprintf(
			"A replacement removed a line break. Check whether the join was intended; the parser diagnostic below may have another cause.\nJoined by %s:\n%s%s\n%s",
			which, strings.Join(shownLines, "\n"), omittedClause, syntaxErr,
		)
	}
	res := map[string]any{
		"path":                p,
		"ok":                  true,
		"replacementsApplied": len(replacements) - alreadyApplied - len(skipped),
		"totalLines":          countFileLines(finalContent),
	}
	if fusedNote != "" {
		res["syntaxError"] = fusedNote
	} else {
		if len(dropped) > 0 && len(located) > 0 {
			prefix := fmt.Sprintf("%d replacements", len(dropped))
			if len(dropped) == 1 {
				prefix = "A replacement"
			}
			res["newlineNote"] = fmt.Sprintf("%s removed the line break after the replaced text (old_string ended with a newline, new_string does not), so the next line now continues on the same line. Check the excerpt; add the newline back if that was not intended.", prefix)
		}
		if syntaxErr != "" {
			res["syntaxError"] = syntaxErr
		}
	}
	if sameMod != "" {
		res["sameModuleNote"] = sameMod
	}
	if skippedNote != "" {
		res["skippedNote"] = skippedNote
	}
	if alreadyApplied > 0 {
		res["alreadyApplied"] = alreadyApplied
		res["note"] = alreadyNote
	}
	if excerpt != "" {
		res["excerpt"] = tb.sanitizeFileContent(excerpt, p)
	}
	return res, nil
}

func (tb *toolBuilder) searchFiles(ctx context.Context, input map[string]any) (any, error) {
	pattern := inputString(input, "pattern")
	p, err := tb.resolve(inputString(input, "path"), "file")
	if err != nil {
		return nil, err
	}
	include := inputString(input, "include")
	contextLines := 0
	if rawCtx := inputFloatPtr(input, "contextLines"); rawCtx != nil {
		contextLines = min(max(int(*rawCtx), 0), MaxSearchContextLines)
	} else if rawCtx := inputFloatPtr(input, "context"); rawCtx != nil {
		contextLines = min(max(int(*rawCtx), 0), MaxSearchContextLines)
	}
	var includes []string
	if include != "" {
		includes = ExpandBraceGlob(include)
		if includes == nil {
			return map[string]any{"error": includeGlobError}, nil
		}
	}
	if symErr := tb.checkSymlink(ctx, p, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	globParts := make([]string, len(includes))
	for i, inc := range includes {
		globParts[i] = "--include=" + ShellQuote(inc)
	}
	globArg := strings.Join(globParts, " ")
	ctxArg := ""
	if contextLines > 0 {
		ctxArg = fmt.Sprintf("-C %d", contextLines)
	}
	grepArgs := fmt.Sprintf("-rnH %s %s %s --max-count=%d -- %s %s", globArg, ctxArg, tb.grepExcludeArgs(p), MaxSearchResults, ShellQuote(pattern), ShellQuote(p))
	res, err := tb.backend.Run(ctx, fmt.Sprintf(`{ grep -E %s; s=$?; if [ "$s" -eq 2 ]; then grep -F %s; fi; } 2>/dev/null || true`, grepArgs, grepArgs), &ExecOptions{Timeout: searchTimeoutMS})
	if err != nil {
		if IsCommandTimeout(err) {
			return map[string]any{
				"error": SearchTimeoutError("search_files", p, pattern, searchTimeoutMS/1000,
					`Give `+"`path`"+` the subdirectory you mean and narrow with `+"`include`"+` (e.g. "*.ts"), or use find_files with the directory in the pattern.`),
			}, nil
		}
		return map[string]any{"error": fmt.Sprintf("Search failed: %s", err.Error())}, nil
	}
	output := StripControlChars(strings.TrimSpace(res.Stdout))
	if output == "" {
		return map[string]any{"pattern": pattern, "path": p, "matches": []any{}}, nil
	}
	capLimit := MaxSearchResults
	if contextLines > 0 {
		capLimit = MaxSearchResults * (contextLines*2 + 2)
	}
	lines := strings.Split(output, "\n")
	if len(lines) > capLimit {
		lines = lines[:capLimit]
	}
	matches := make([]map[string]any, 0, len(lines))
	for _, line := range lines {
		if line == "--" {
			continue
		}
		if hit := reGrepMatchLine.FindStringSubmatch(line); hit != nil {
			n, _ := strconv.Atoi(hit[2])
			m := map[string]any{
				"file":    hit[1],
				"line":    n,
				"content": tb.sanitizeFileContent(hit[3], hit[1]),
			}
			if contextLines > 0 {
				m["match"] = true
			}
			matches = append(matches, m)
			continue
		}
		if contextLines > 0 {
			if ctxHit := reGrepContextLine.FindStringSubmatch(line); ctxHit != nil {
				n, _ := strconv.Atoi(ctxHit[2])
				matches = append(matches, map[string]any{
					"file":    ctxHit[1],
					"line":    n,
					"content": tb.sanitizeFileContent(ctxHit[3], ctxHit[1]),
					"match":   false,
				})
				continue
			}
		}
		matches = append(matches, map[string]any{
			"file":    "",
			"line":    0,
			"content": tb.sanitizeFileContent(line, ""),
		})
	}
	return map[string]any{"pattern": pattern, "path": p, "matches": matches}, nil
}

func (tb *toolBuilder) findFiles(ctx context.Context, input map[string]any) (any, error) {
	pattern := inputString(input, "pattern")
	p, err := tb.resolve(inputString(input, "path"), "file")
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(pattern) == "" {
		return map[string]any{
			"error": `find_files requires a non-empty "pattern" argument (a filename or glob, e.g. "*.tsx" or "index.ts").`,
		}, nil
	}
	patterns := ExpandBraceGlob(pattern)
	if patterns == nil {
		return map[string]any{"error": findPatternError}, nil
	}
	if symErr := tb.checkSymlink(ctx, p, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	prefixes := make([]string, len(patterns))
	for i, pat := range patterns {
		prefixes[i] = LiteralDirPrefix(pat, p)
	}
	prefixDir := prefixes[0]
	for _, pref := range prefixes[1:] {
		if pref != prefixDir {
			prefixDir = ""
			break
		}
	}
	findRoot := p
	findArgs := findArgsForPatterns(patterns)
	missingPrefix := ""
	if prefixDir != "" {
		candidate := strings.TrimRight(p, "/") + "/" + prefixDir
		probe, pErr := tb.backend.Run(ctx, "test -d "+ShellQuote(candidate), &ExecOptions{Timeout: searchTimeoutMS})
		if pErr != nil {
			if IsCommandTimeout(pErr) {
				return map[string]any{
					"error": SearchTimeoutError("find_files", p, pattern, searchTimeoutMS/1000,
						fmt.Sprintf("Give `path` the directory you mean (a package's own folder rather than all of %s) or use list_files on it, and keep the pattern narrow.", p)),
				}, nil
			}
			return map[string]any{"error": fmt.Sprintf("Find failed: %s", pErr.Error())}, nil
		}
		if probe.ExitCode == 0 {
			findRoot = candidate
			remArgs := make([]string, len(patterns))
			for i, pat := range patterns {
				clean := reLeadingDotSlashes.ReplaceAllString(pat, "")
				rem := ""
				if len(clean) > len(prefixDir)+1 {
					rem = clean[len(prefixDir)+1:]
				}
				remArgs[i] = FindPathArgs(rem)
			}
			findArgs = joinFindArgs(remArgs)
		} else {
			missingPrefix = fmt.Sprintf("%q does not exist; searched all of %s.", candidate, p)
		}
	}
	res, err := tb.backend.Run(ctx, fmt.Sprintf("find %s %s %s -print 2>/dev/null | head -%d", ShellQuote(findRoot), tb.findPruneArgs(findRoot), findArgs, MaxFindResults), &ExecOptions{Timeout: searchTimeoutMS})
	if err != nil {
		if IsCommandTimeout(err) {
			searched := p
			if findRoot != p {
				searched = fmt.Sprintf("%s (under %s)", findRoot, p)
			}
			return map[string]any{
				"error": SearchTimeoutError("find_files", searched, pattern, searchTimeoutMS/1000,
					fmt.Sprintf("Give `path` the directory you mean (a package's own folder rather than all of %s) or use list_files on it, and keep the pattern narrow.", p)),
			}, nil
		}
		return map[string]any{"error": fmt.Sprintf("Find failed: %s", err.Error())}, nil
	}
	files := []string{}
	for _, line := range strings.Split(strings.TrimSpace(res.Stdout), "\n") {
		if line != "" {
			files = append(files, line)
		}
	}
	var notes []string
	if missingPrefix != "" {
		notes = append(notes, missingPrefix)
	}
	if len(files) == 0 && strings.Contains(pattern, "/") {
		notes = append(notes, fmt.Sprintf(`"%s" contains a "/", so it was matched against each file's PATH below %s (a leading "*/" is implicit), not against the file name — no path matched it. list_files shows the real entries.`, pattern, p))
	}
	out := map[string]any{"pattern": pattern, "path": p, "files": files}
	if len(notes) > 0 {
		out["note"] = strings.Join(notes, " ")
	}
	return out, nil
}

func (tb *toolBuilder) createDirectory(ctx context.Context, input map[string]any) (any, error) {
	p, err := tb.resolveWrite(ctx, inputString(input, "path"))
	if err != nil {
		return nil, err
	}
	parent := posixpath.Dir(p)
	if parent == "" || parent == "." {
		parent = tb.root
	}
	if symErr := tb.checkSymlink(ctx, parent, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	if _, err := tb.backend.Run(ctx, "mkdir -p "+ShellQuote(p), nil); err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to create directory %s: %s", p, err.Error())}, nil
	}
	if tb.config.OnFileChange != nil {
		tb.config.OnFileChange(FileChangeEvent{Type: "created", Path: p})
	}
	return map[string]any{"path": p, "ok": true}, nil
}

func (tb *toolBuilder) renameFile(ctx context.Context, input map[string]any) (any, error) {
	oldPath, err := tb.resolveWrite(ctx, inputString(input, "old_path"))
	if err != nil {
		return nil, err
	}
	newPath, err := tb.resolveWrite(ctx, inputString(input, "new_path"))
	if err != nil {
		return nil, err
	}
	if symErr := tb.checkSymlink(ctx, oldPath, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	newParent := posixpath.Dir(newPath)
	if newParent == "" || newParent == "." {
		newParent = tb.root
	}
	if symErr := tb.checkSymlink(ctx, newParent, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	if _, err := tb.backend.Run(ctx, "mkdir -p "+ShellQuote(newParent), nil); err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to rename %s: %s", oldPath, err.Error())}, nil
	}
	if _, err := tb.backend.Run(ctx, fmt.Sprintf("mv %s %s", ShellQuote(oldPath), ShellQuote(newPath)), nil); err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to rename %s: %s", oldPath, err.Error())}, nil
	}
	if tb.config.OnFileChange != nil {
		tb.config.OnFileChange(FileChangeEvent{Type: "deleted", Path: oldPath})
		tb.config.OnFileChange(FileChangeEvent{Type: "created", Path: newPath})
	}
	return map[string]any{"old_path": oldPath, "new_path": newPath, "ok": true}, nil
}

func (tb *toolBuilder) deleteFile(ctx context.Context, input map[string]any) (any, error) {
	p, err := tb.resolveWrite(ctx, inputString(input, "path"))
	if err != nil {
		return nil, err
	}
	if symErr := tb.checkSymlink(ctx, p, nil); symErr != "" {
		return map[string]any{"error": symErr}, nil
	}
	if err := tb.backend.DeleteFile(ctx, p); err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to delete %s: %s", p, err.Error())}, nil
	}
	if tb.config.OnFileChange != nil {
		tb.config.OnFileChange(FileChangeEvent{Type: "deleted", Path: p})
	}
	return map[string]any{"path": p, "ok": true}, nil
}

func (tb *toolBuilder) loadSkill(ctx context.Context, input map[string]any) (any, error) {
	name := inputString(input, "name")
	if name == "" {
		return map[string]any{"error": "Skill name is required."}, nil
	}
	if strings.Contains(name, "/") {
		p, err := tb.resolve(name, "file")
		if err != nil {
			return nil, err
		}
		if symErr := tb.checkSymlink(ctx, p, nil); symErr != "" {
			return map[string]any{"error": symErr}, nil
		}
		content, err := tb.backend.ReadFile(ctx, p)
		if err != nil {
			return map[string]any{"error": fmt.Sprintf("Skill not found at path: %s", name)}, nil
		}
		return map[string]any{"name": name, "path": p, "content": tb.sanitizeFileContent(content, p)}, nil
	}
	for _, dir := range []string{".agents/skills", ".claude/skills"} {
		skillPath := fmt.Sprintf("%s/%s/%s/SKILL.md", tb.root, dir, name)
		if tb.checkSymlink(ctx, skillPath, nil) != "" {
			continue
		}
		content, err := tb.backend.ReadFile(ctx, skillPath)
		if err != nil {
			continue
		}
		return map[string]any{
			"name":    name,
			"path":    fmt.Sprintf("%s/%s/SKILL.md", dir, name),
			"content": tb.sanitizeFileContent(content, skillPath),
		}, nil
	}
	return map[string]any{
		"error": fmt.Sprintf("Skill '%s' not found. Searched .agents/skills/%s/SKILL.md and .claude/skills/%s/SKILL.md", name, name, name),
	}, nil
}

func (tb *toolBuilder) savePlan(ctx context.Context, input map[string]any) (any, error) {
	name := inputString(input, "name")
	content := ""
	for _, key := range []string{"content", "body", "plan", "markdown", "text"} {
		if s, ok := input[key].(string); ok {
			content = s
			break
		}
	}
	packages, _ := input["packages"].([]any)
	if packages == nil {
		packages = []any{}
	}
	if strings.TrimSpace(content) == "" {
		return map[string]any{
			"error": "save_plan received no plan text. Put the full markdown plan in the `content` field — a checklist with every actionable step as a `- [ ]` checkbox.",
		}, nil
	}
	if !reChecklistLine.MatchString(content) {
		return map[string]any{
			"error": "Plan rejected: it must be a markdown checklist. Resend the SAME plan with every actionable step as a `- [ ]` checkbox line (grouped under short headings) so each step can be marked `- [x]` as it is completed.",
		}, nil
	}
	slug := rePlanSlugBad.ReplaceAllString(strings.ToLower(name), "-")
	if len(slug) > 60 {
		slug = slug[:60]
	}
	date := time.Now().UTC().Format("2006-01-02")
	plansDir := tb.root + "/.agents/plans"
	if _, err := tb.backend.Run(ctx, "mkdir -p "+ShellQuote(plansDir), nil); err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to save plan: %s", err.Error())}, nil
	}
	nextNum := 1
	if entries, err := tb.backend.ReadDir(ctx, plansDir); err == nil {
		for _, e := range entries {
			if m := rePlanSeqPrefix.FindStringSubmatch(e.Name); m != nil {
				if n, pErr := strconv.Atoi(m[1]); pErr == nil && n+1 > nextNum {
					nextNum = n + 1
				}
			}
		}
	}
	filename := fmt.Sprintf("%02d-%s-%s.md", nextNum, slug, date)
	planPath := plansDir + "/" + filename
	if err := tb.backend.WriteFile(ctx, planPath, content); err != nil {
		return map[string]any{"error": fmt.Sprintf("Failed to save plan: %s", err.Error())}, nil
	}
	return map[string]any{
		"path":     planPath,
		"ok":       true,
		"content":  content,
		"name":     name,
		"packages": packages,
	}, nil
}
