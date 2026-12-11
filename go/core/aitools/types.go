package aitools

import "context"

// BackendDirEntry represents one directory entry returned by ExecutionBackend.ReadDir.
type BackendDirEntry struct {
	Name string `json:"name"`
	Type string `json:"type"` // "file" or "directory"
}

// ExecOptions configures one ExecutionBackend.Run call.
type ExecOptions struct {
	Cwd      string
	Timeout  int // milliseconds
	BudgetMS int // milliseconds enforced inside the backend shell
}

// ExecResult captures stdout, stderr, and exit code from ExecutionBackend.Run.
type ExecResult struct {
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	ExitCode int    `json:"exitCode"`
}

// ReadFileForUpdateResult is returned by BatchFileBackend.ReadFileForUpdate.
// ContentSet distinguishes a missing file (Content == nil && ContentSet == true),
// a returned text file (Content != nil && ContentSet == true), and an omitted
// text read that falls back to native ReadFile (ContentSet == false).
type ReadFileForUpdateResult struct {
	RealPath   string
	Content    *string
	ContentSet bool
}

// ReplaceFileAndCheckResult is returned by BatchFileBackend.ReplaceFileAndCheck.
type ReplaceFileAndCheckResult struct {
	RealPath   string
	Refused    bool
	OldContent *string
	Check      *ExecResult
}

// ExecutionBackend abstracts over the execution environment (sandbox or host filesystem).
type ExecutionBackend interface {
	ProjectRoot() string
	HostFS() bool
	ReadFile(ctx context.Context, path string) (string, error)
	WriteFile(ctx context.Context, path string, content string) error
	DeleteFile(ctx context.Context, path string) error
	ReadDir(ctx context.Context, path string) ([]BackendDirEntry, error)
	Run(ctx context.Context, command string, opts *ExecOptions) (ExecResult, error)
}

// BatchFileBackend is an optional interface implemented by backends that support
// single-round-trip path resolution, bounded reads, and write-plus-parse-check batching.
type BatchFileBackend interface {
	ReadFileForUpdate(ctx context.Context, path string, symlinkRoot string) (*ReadFileForUpdateResult, error)
	WriteFileAndCheck(ctx context.Context, path string, content string, command string) (*ExecResult, error)
	ReplaceFileAndCheck(ctx context.Context, path string, content string, command string, symlinkRoot string) (*ReplaceFileAndCheckResult, error)
}

// BackgroundScriptShell is the shell that executes background task scripts.
const BackgroundScriptShell = "bash"

// SupportsBackgroundScriptPreparation is true because exec_command honors
// ToolBuildConfig.PrepareBackgroundScript before launching background scripts.
const SupportsBackgroundScriptPreparation = true

// SuiteBudgetDrift records a single setting where the run's config differed from the suite's.
type SuiteBudgetDrift struct {
	Used  string `json:"used"`
	Suite string `json:"suite"`
}

// SuiteBudgetPin describes suite settings restored onto a Playwright run command.
type SuiteBudgetPin struct {
	Flags  []string                    `json:"flags"`
	Note   string                      `json:"note"`
	Config string                      `json:"config,omitempty"`
	Values map[string]string           `json:"values,omitempty"`
	Drift  map[string]SuiteBudgetDrift `json:"drift,omitempty"`
}

// RunEnvSetting is a single NAME=value environment requirement for a suite rerun.
type RunEnvSetting struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// FileDiffEvent is emitted when a tracked file changes contents.
type FileDiffEvent struct {
	Path       string  `json:"path"`
	OldContent *string `json:"oldContent"`
	NewContent string  `json:"newContent"`
}

// FileChangeEvent is emitted when a file is created, modified, or deleted structurally.
type FileChangeEvent struct {
	Type string `json:"type"` // "created", "modified", or "deleted"
	Path string `json:"path"`
}

// SkillEntry holds metadata for a discovered skill (used in PromptContext).
type SkillEntry struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Path        string `json:"path"`
}

// PromptContext configures composable system prompt generation.
type PromptContext struct {
	AgentName        string       `json:"agentName"`
	ProjectRoot      string       `json:"projectRoot"`
	Tools            []string     `json:"tools"`
	ProjectDocs      string       `json:"projectDocs,omitempty"`
	Skills           []string     `json:"skills,omitempty"`
	DiscoveredSkills []SkillEntry `json:"discoveredSkills,omitempty"`
	CustomSections   []string     `json:"customSections,omitempty"`
}

// ToolBuildConfig configures BuildTools security, callbacks, budgets, and tool selection.
type ToolBuildConfig struct {
	Include                 []string
	Exclude                 []string
	PathGuards              *bool
	SymlinkGuards           *bool
	RedactSecrets           *bool
	BlockDangerousCommands  bool
	BlockCommand            func(command string, cwd string) string
	ExecTimeoutMS           int
	CommandBudgetMS         int
	WaitBudgetMS            int
	YieldOnFirstFailureFor  func(taskID string) string
	OverCeilingGraceMS      int
	SearchExcludedDirs      []string
	OutlineLargeHTML        func() bool
	ExcludedTestTitles      func() []string
	RequiredSuiteEnv        func(ctx context.Context, command string, cwd string) ([]RunEnvSetting, error)
	SuiteBudget             func(ctx context.Context, command string, cwd string) (*SuiteBudgetPin, error)
	SuiteRunMS              func(ctx context.Context, command string, cwd string) (*int, error)
	OnAfterWrite            func(ctx context.Context, path string) error
	PrepareBackgroundScript func(ctx context.Context, path string, content string) error
	OnFileDiff              func(event FileDiffEvent)
	OnFileChange            func(event FileChangeEvent)
}

func boolDefault(v *bool, fallback bool) bool {
	if v == nil {
		return fallback
	}
	return *v
}

// BoolPtr returns a pointer to v (helper for optional ToolBuildConfig flags).
func BoolPtr(v bool) *bool { return &v }
