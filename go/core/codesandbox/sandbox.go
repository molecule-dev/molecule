// Package codesandbox defines scoped compute sandboxes and their capabilities.
package codesandbox

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "codeSandbox"

var (
	ErrNoProvider    = errors.New("code sandbox: no provider registered")
	ErrInput         = errors.New("code sandbox: invalid input")
	ErrNotFound      = errors.New("code sandbox: sandbox not found")
	ErrFileNotFound  = errors.New("code sandbox: path not found")
	ErrTemplateInUse = errors.New("code sandbox: template is in use")
	ErrUnsupported   = errors.New("code sandbox: operation is unavailable")
	ErrUpstream      = errors.New("code sandbox: upstream request failed")
	ErrOutput        = errors.New("code sandbox: incomplete or oversized output")
)

type Status string

const (
	Creating Status = "creating"
	Running  Status = "running"
	Sleeping Status = "sleeping"
	Stopped  Status = "stopped"
)

func (s Status) valid() bool {
	switch s {
	case Creating, Running, Sleeping, Stopped:
		return true
	default:
		return false
	}
}

// IdleAction controls what the provider does when an active sandbox goes idle.
type IdleAction string

const (
	IdleOff     IdleAction = "off"
	IdleStop    IdleAction = "stop"
	IdleSuspend IdleAction = "suspend"
)

// Valid reports whether action is a recognized idle policy.
func (a IdleAction) Valid() bool {
	switch a {
	case IdleOff, IdleStop, IdleSuspend:
		return true
	default:
		return false
	}
}

const (
	CPUKindShared      = "shared"
	CPUKindPerformance = "performance"
)

type Create struct {
	ProjectID        string
	Template         string
	Env              map[string]string
	SelfDeliveredEnv map[string]string
	Labels           map[string]string
	VolumeName       string
	VolumeMountPath  string
	Lifetime         time.Duration
	Ephemeral        bool
	Resources        ResourceLimits
	Region           string
	Image            string
	PublishPorts     []int
	IdleAction       IdleAction
	// Command is an optional startup argument vector. Providers pass it through without shell parsing.
	Command       []string
	RestartPolicy RestartPolicy
}

type RestartPolicy string

const (
	RestartNever     RestartPolicy = "no"
	RestartOnFailure RestartPolicy = "on-failure"
	RestartAlways    RestartPolicy = "always"
)

// ValidateStartup rejects invalid or contradictory process, idle, port, and restart settings.
func (input Create) ValidateStartup() error {
	if input.RestartPolicy != "" && input.RestartPolicy != RestartNever && input.RestartPolicy != RestartOnFailure && input.RestartPolicy != RestartAlways {
		return ErrInput
	}
	if (input.RestartPolicy == RestartOnFailure || input.RestartPolicy == RestartAlways) && (len(input.Command) == 0 || input.Ephemeral) {
		return ErrInput
	}
	if input.IdleAction != "" && !input.IdleAction.Valid() {
		return ErrInput
	}
	if input.Resources.CPUKind != "" && input.Resources.CPUKind != CPUKindShared && input.Resources.CPUKind != CPUKindPerformance {
		return ErrInput
	}
	for _, port := range input.PublishPorts {
		if port < 1 || port > 65535 {
			return ErrInput
		}
	}
	return validateCommandArgv(input.Command)
}

func validateCommandArgv(command []string) error {
	if command == nil {
		return nil
	}
	if len(command) == 0 || len(command) > 256 || strings.TrimSpace(command[0]) == "" {
		return ErrInput
	}
	for _, argument := range command {
		if len(argument) > 32768 || strings.ContainsRune(argument, 0) {
			return ErrInput
		}
	}
	return nil
}

// ResourceLimits are optional requests within the platform's configured maxima.
// Zero-valued fields use provider defaults on create and keep current values on update.
type ResourceLimits struct {
	CPU       float64 `json:"cpu,omitempty"`
	CPUKind   string  `json:"cpuKind,omitempty"`
	MemoryMB  int64   `json:"memoryMB,omitempty"`
	DiskMB    int64   `json:"diskMB,omitempty"`
	PIDsLimit int64   `json:"pidsLimit,omitempty"`
}

// ResourceAdjuster can change the supported limits of an existing sandbox.
type ResourceAdjuster interface {
	SetResources(context.Context, ResourceLimits) error
}

// HostingCapabilities describes infrastructure that can serve persistent public workloads.
type HostingCapabilities struct {
	LongLived bool `json:"longLived"`
	Routable  bool `json:"routable"`
}

// HostingProvider explicitly declares the guarantees needed for deployment.
type HostingProvider interface {
	Provider
	HostingCapabilities() HostingCapabilities
}

// Headroom holds provider measurements. Nil fields represent unavailable measurements.
type Headroom struct {
	DiskBytes   *uint64 `json:"diskBytes,omitempty"`
	Inodes      *uint64 `json:"inodes,omitempty"`
	MemoryBytes *uint64 `json:"memoryBytes,omitempty"`
}

// Capacity reports measured resources and any provider-specific admission verdict.
type Capacity struct {
	Admits   *bool    `json:"admits"`
	Detail   string   `json:"detail"`
	Headroom Headroom `json:"headroom"`
}

// CapacityProvider can report headroom without allocating a sandbox.
type CapacityProvider interface {
	Provider
	Capacity(context.Context) (Capacity, error)
}

// VolumeInfo reports provider-observed state for a durable named volume.
type VolumeInfo struct {
	Name      string     `json:"name"`
	Attached  bool       `json:"attached"`
	CreatedAt *time.Time `json:"createdAt"`
	SizeBytes *int64     `json:"sizeBytes"`
}

type ListVolumesOptions struct {
	NamePrefix string
	Attached   *bool
}

// VolumeProvider manages durable workspaces without exposing unrelated host storage.
type VolumeProvider interface {
	Provider
	CreateVolume(context.Context, string) error
	VolumeExists(context.Context, string) (bool, error)
	ListVolumes(context.Context, ListVolumesOptions) ([]VolumeInfo, error)
	RemoveVolume(context.Context, string) error
}

// Template is a reusable snapshot. A zero CreatedAt means the vendor did not report a creation time.
type Template struct {
	ID, Ref   string
	CreatedAt time.Time
	SizeBytes *int64
	Label     string
	InUse     bool
}

type CommitTemplateOptions struct {
	SandboxID, TemplateID string
	CapturePaths          []string
	Label                 string
}

// TemplateProvider persists sandbox state for reuse after the original sandbox terminates.
type TemplateProvider interface {
	Provider
	CommitTemplate(context.Context, CommitTemplateOptions) (Template, error)
	GetTemplate(context.Context, string) (*Template, error)
	ListTemplates(context.Context, string) ([]Template, error)
	RemoveTemplate(context.Context, string) error
}

// TemplatePublisher pushes and fetches templates across a remote registry.
type TemplatePublisher interface {
	TemplateProvider
	PublishTemplate(context.Context, string) error
	FetchTemplate(context.Context, string) (*Template, error)
}

// IdlePolicyProvider exposes the provider's configured default idle behavior.
type IdlePolicyProvider interface {
	Provider
	DefaultIdleAction() IdleAction
}

// IdleActionController changes the idle policy of an existing sandbox.
type IdleActionController interface {
	Sandbox
	SetIdleAction(context.Context, IdleAction) error
}

// ActivateOptions switches a parked sandbox to a live workload command and idle policy.
type ActivateOptions struct {
	Command    []string
	IdleAction IdleAction
}

// Validate checks the activation command vector and optional idle policy.
func (opts ActivateOptions) Validate() error {
	if len(opts.Command) == 0 {
		return ErrInput
	}
	if err := validateCommandArgv(opts.Command); err != nil {
		return err
	}
	if opts.IdleAction != "" && !opts.IdleAction.Valid() {
		return ErrInput
	}
	return nil
}

// Activator promotes an idle or parked sandbox to a live command without recreating it.
type Activator interface {
	Provider
	Activate(context.Context, string, ActivateOptions) error
}

type Query struct {
	ProjectID string
	Status    Status
	Statuses  []Status
	Labels    map[string]string
}

// Validate checks lifecycle states before a provider requests the remote inventory.
func (q Query) Validate() error {
	if q.Status != "" && !q.Status.valid() {
		return ErrInput
	}
	for _, status := range q.Statuses {
		if !status.valid() {
			return ErrInput
		}
	}
	return nil
}

// Matches applies optional filters after a provider has established resource ownership.
func (q Query) Matches(sandbox Descriptor) bool {
	if q.ProjectID != "" && sandbox.ProjectID != q.ProjectID ||
		q.Status != "" && sandbox.Status != q.Status ||
		q.Statuses != nil && !slices.Contains(q.Statuses, sandbox.Status) {
		return false
	}
	for key, value := range q.Labels {
		if actual, exists := sandbox.Labels[key]; !exists || actual != value {
			return false
		}
	}
	return true
}

// PortMapping is the observed route from the caller to a sandbox's listening port.
type PortMapping struct {
	SandboxPort int    `json:"sandboxPort"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
}

type Descriptor struct {
	ID        string
	ProjectID string
	Status    Status
	Labels    map[string]string
	CreatedAt time.Time
	// StartedAt is zero when the provider has no recorded start.
	StartedAt   time.Time
	EndsAt      time.Time
	Template    string
	TemplateRef string
	VolumeName  string
	Ports       []PortMapping
}

type ExecOptions struct {
	Directory   string
	Environment map[string]string
	Timeout     time.Duration
}

type ExecResult struct {
	Stdout, Stderr string
	ExitCode       int
}

type TerminalSize struct {
	Columns int `json:"cols"`
	Rows    int `json:"rows"`
}

type SpawnOptions struct {
	ExecOptions
	Terminal *TerminalSize
}

type ProcessStream string

const (
	ProcessStdout ProcessStream = "stdout"
	ProcessStderr ProcessStream = "stderr"
	ProcessPTY    ProcessStream = "pty"
)

type ProcessOutput struct {
	Stream ProcessStream
	Data   []byte
}

// Process is a running command. Read Output while the process runs. A caller
// that cannot keep up receives ErrOutput from Wait when the bounded queue fills.
// Wait may report an exit code of -1 when the guest exits on a signal.
type Process interface {
	PID() uint32
	Output() <-chan ProcessOutput
	Wait(context.Context) (int, error)
	WriteInput(context.Context, []byte) error
	Resize(context.Context, TerminalSize) error
	Kill(context.Context) error
}

type ProcessSpawner interface {
	Sandbox
	Spawn(context.Context, string, SpawnOptions) (Process, error)
}

type DirEntry struct {
	Name          string
	Directory     bool
	Size          int64
	SymlinkTarget *string
}

// Provider's listing and description operations leave the remote deadline and state unchanged.
type Provider interface {
	Name() string
	Create(context.Context, Create) (Sandbox, error)
	Get(context.Context, string) (Sandbox, error)
	Describe(context.Context, string) (Descriptor, error)
	List(context.Context, Query) ([]Descriptor, error)
	Destroy(context.Context, string) error
}

type Sandbox interface {
	ID() string
	PreviewURL(port int) (string, error)
	Sleep(context.Context) error
	Wake(context.Context) error
	KeepAlive(context.Context, time.Duration) error
	Exec(context.Context, string, ExecOptions) (ExecResult, error)
	ReadFile(context.Context, string) ([]byte, error)
	WriteFile(context.Context, string, []byte) error
	ReadDir(context.Context, string) ([]DirEntry, error)
	DeleteFile(context.Context, string) error
}

// FileReader only reads bytes. It cannot run commands, extend a deadline, or wake a sandbox.
type FileReader interface {
	ReadFile(context.Context, string) ([]byte, error)
}

// PassiveArchiveReader can also export a workspace without running a guest command.
type PassiveArchiveReader interface {
	FileReader
	ExportFiles(context.Context, string, ArchiveOptions) (io.ReadCloser, error)
}

// ReadOnlyProvider opens passive file access when the sandbox is already available.
// A nil reader and no error means the requested sandbox is currently unavailable for passive access.
type ReadOnlyProvider interface {
	Provider
	ReadOnly(context.Context, string) (FileReader, error)
}

type ArchiveOptions struct {
	MaxBytes int64
	Timeout  time.Duration
}

// ArchiveExporter streams a POSIX tar rooted at the basename of the given
// path. The caller closes the returned stream to release provider scratch.
type ArchiveExporter interface {
	Sandbox
	ExportFiles(context.Context, string, ArchiveOptions) (io.ReadCloser, error)
}

// ArchiveImporter extracts tar data into an absolute directory in the sandbox.
// It disregards archive ownership, privileged mode bits, and extended attributes.
type ArchiveImporter interface {
	Sandbox
	ImportFiles(context.Context, string, io.Reader, ArchiveOptions) error
}

type SignedArchiveOptions struct {
	ArchiveOptions
	MaxSourceBytes int64
}

// ArchiveReadLease authorizes reading one prepared archive until ExpiresAt.
// Keep ReadURL private and close the lease to remove the provider's scratch.
type ArchiveReadLease interface {
	ReadURL() string
	ExpiresAt() time.Time
	Close() error
}

type SignedArchiveExporter interface {
	Sandbox
	ExportArchive(context.Context, string, SignedArchiveOptions) (ArchiveReadLease, error)
}

// DirectTransferOptions bounds a sandbox-to-sandbox archive transfer without streaming through the caller.
type DirectTransferOptions struct {
	MaxBytes        int64
	MaxArchiveBytes int64
	Timeout         time.Duration
	AfterExtract    string
}

// DirectArchiveImporter transfers an archive directly from a SignedArchiveExporter into this sandbox.
// It returns (false, nil) only when the transfer could not start before touching destination files.
type DirectArchiveImporter interface {
	Sandbox
	ImportFilesFrom(ctx context.Context, targetPath string, source Sandbox, sourcePath string, opts DirectTransferOptions) (bool, error)
}

type FileChangeType string

const (
	FileCreate FileChangeType = "create"
	FileModify FileChangeType = "modify"
	FileDelete FileChangeType = "delete"
)

type FileChangeEvent struct {
	Type FileChangeType `json:"type"`
	Path string         `json:"path"`
}

// FileWatcher subscribes to workspace file-change events and returns an unsubscribe callback.
type FileWatcher interface {
	OnFileChange(func(FileChangeEvent)) func()
}

// LifecycleController can stop or suspend a sandbox and start it again.
// A stopped handle remains valid. Hibernator and Resumer report whether the
// provider can preserve processes across suspension.
type LifecycleController interface {
	Sandbox
	Start(context.Context) error
	Stop(context.Context) error
}

// Hibernation reports whether the provider preserved the running process tree.
type Hibernation struct {
	ProcessesPreserved bool   `json:"processesPreserved"`
	Mechanism          string `json:"mechanism"`
	Detail             string `json:"detail,omitempty"`
}

// Hibernator reports the actual cost of suspending a sandbox.
type Hibernator interface {
	Hibernate(context.Context) (Hibernation, error)
}

// Resumer reports whether applications kept running across the last wake.
type Resumer interface {
	Resume(context.Context) (Hibernation, error)
}

// RestrictedNetwork is implemented only by sandboxes with provider-enforced
// outbound rules that can be checked from inside the guest before a credential
// is delivered. A caller should treat either method returning an error as a
// failed restriction.
type RestrictedNetwork interface {
	Sandbox
	RestrictNetwork(context.Context, []string) error
	VerifyNetwork(context.Context, string) error
}

// PublicInternetNetwork explicitly permits public egress with internal ranges denied.
type PublicInternetNetwork interface {
	RestrictedNetwork
	AllowPublicInternet(context.Context) error
}

type EgressState string

const (
	EgressFiltered     EgressState = "filtered"
	EgressOpen         EgressState = "open"
	EgressInconclusive EgressState = "inconclusive"
)

type EgressVerdict struct {
	State       EgressState `json:"state"`
	Detail      string      `json:"detail"`
	Remediation string      `json:"remediation,omitempty"`
}

// EgressVerifier checks actual traffic in an isolated sandbox.
type EgressVerifier interface {
	Provider
	VerifyEgress(context.Context) (EgressVerdict, error)
}

func SetProvider(registry *bond.Registry, name string, provider Provider) error {
	if name == "" {
		return bond.Replace(registry, Category, provider)
	}
	return bond.ReplaceNamed(registry, Category, name, provider)
}

func GetProvider(registry *bond.Registry, name string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	if name == "" {
		return bond.Get[Provider](registry, Category)
	}
	return bond.GetNamed[Provider](registry, Category, name)
}

func HasProvider(registry *bond.Registry, name string) bool {
	_, exists := GetProvider(registry, name)
	return exists
}

func RequireProvider(registry *bond.Registry, name string) (Provider, error) {
	if provider, exists := GetProvider(registry, name); exists {
		return provider, nil
	}
	if name != "" {
		return nil, fmt.Errorf("%w (named provider: %q)", ErrNoProvider, name)
	}
	return nil, ErrNoProvider
}

// RequireHostingProvider rejects providers without both documented hosting guarantees.
func RequireHostingProvider(registry *bond.Registry, name string) (HostingProvider, error) {
	provider, err := RequireProvider(registry, name)
	if err != nil {
		return nil, err
	}
	hosting, ok := provider.(HostingProvider)
	if !ok {
		return nil, ErrUnsupported
	}
	limits := hosting.HostingCapabilities()
	if !limits.LongLived || !limits.Routable {
		return nil, ErrUnsupported
	}
	return hosting, nil
}
