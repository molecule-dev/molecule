package pglite

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/gofrs/flock"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/lifecycle"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

//go:embed embedded.mjs
var engineSource string

var ErrEngine = errors.New("pglite: could not run the local engine")
var ErrDirectoryInUse = errors.New("pglite: the database directory already has a managed engine")

const MemoryDirectory = "memory://"

const socketFile = ".s.PGSQL.5432"

// EmbeddedConfig runs the PGlite WASM engine using dependencies installed by
// the deployment. DataDir defaults to PGLITE_DATA_DIR and then ./data/pglite.
// Use MemoryDirectory for an independent in-memory database.
type EmbeddedConfig struct {
	DataDir string
	// ModulesDir is the deployment directory with the installed Node packages.
	// It defaults to PGLITE_NODE_DIR and then to the current directory.
	ModulesDir     string
	StartupTimeout time.Duration
	// AcquireTimeout defaults to ten seconds for the engine's single connection.
	AcquireTimeout time.Duration
	// Int8AsString returns bigint values as decimal text for JavaScript consumers.
	Int8AsString bool
	// ColumnDecoders overrides the native Go representation for selected SQL
	// type OIDs on this handle. Callbacks can run concurrently.
	ColumnDecoders map[uint32]database.ColumnDecoder
	ObserveFailure database.Observer
	Options        EngineOptions
}

// EngineOptions configures the local WASM engine before its first connection.
type EngineOptions struct {
	// ContribExtensions makes the named built-in PGlite extensions available to SQL migrations.
	ContribExtensions []string `json:"contribExtensions,omitempty"`
	// Extensions enables named, separately packaged PGlite modules.
	Extensions []Extension `json:"extensions,omitempty"`
	// RelaxedDurability lets statements finish before pending filesystem writes are flushed.
	RelaxedDurability bool `json:"relaxedDurability,omitempty"`
	// Vector makes the pinned @electric-sql/pglite-pgvector module available to SQL migrations.
	Vector bool `json:"vector,omitempty"`
}

var extensionName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,62}$`)

// EmbeddedPool owns one reference to an engine and its private Unix socket.
type EmbeddedPool struct {
	*Pool
	dataDirectory string
}

var (
	_ database.Pool              = (*EmbeddedPool)(nil)
	_ database.MigrationProvider = (*EmbeddedPool)(nil)
)

// OpenEmbedded starts or shares one local PGlite engine per persistent
// directory. Close each handle to release its reference. Memory engines are independent.
// Install Node and the @electric-sql/pglite and @electric-sql/pglite-socket
// packages in a deployment-owned directory before starting the application.
func OpenEmbedded(ctx context.Context, cfg EmbeddedConfig) (*EmbeddedPool, error) {
	if cfg.StartupTimeout < 0 || cfg.AcquireTimeout < 0 || runtime.GOOS == "windows" || runtime.GOOS == "js" {
		return nil, ErrConfig
	}
	for oid, decoder := range cfg.ColumnDecoders {
		if oid == 0 || decoder == nil {
			return nil, ErrConfig
		}
	}
	if len(cfg.Options.ContribExtensions) > 64 || len(cfg.Options.Extensions) > 6 {
		return nil, ErrConfig
	}
	seen := make(map[string]struct{}, len(cfg.Options.ContribExtensions))
	for _, name := range cfg.Options.ContribExtensions {
		if _, duplicate := seen[name]; duplicate || !extensionName.MatchString(name) {
			return nil, ErrConfig
		}
		seen[name] = struct{}{}
	}
	cfg.Options.ContribExtensions = slices.Clone(cfg.Options.ContribExtensions)
	slices.Sort(cfg.Options.ContribExtensions)
	cfg.Options.Extensions = slices.Clone(cfg.Options.Extensions)
	slices.Sort(cfg.Options.Extensions)
	for index, extension := range cfg.Options.Extensions {
		if !extension.valid() || index > 0 && cfg.Options.Extensions[index-1] == extension {
			return nil, ErrConfig
		}
	}
	engineOptions, err := json.Marshal(cfg.Options)
	if err != nil {
		return nil, ErrConfig
	}
	if cfg.StartupTimeout == 0 {
		cfg.StartupTimeout = 20 * time.Second
	}
	if cfg.ModulesDir == "" {
		cfg.ModulesDir = os.Getenv(ModulesDirectoryKey)
	}
	if cfg.ModulesDir == "" {
		cfg.ModulesDir = "."
	}
	cfg.DataDir = ChooseDataDir(cfg)
	startup, cancel := context.WithTimeout(ctx, cfg.StartupTimeout)
	defer cancel()
	if err := startup.Err(); err != nil {
		reportConnectFailure(cfg.ObserveFailure, err)
		return nil, err
	}
	dir, err := resolveDirectory(cfg.DataDir)
	if err != nil {
		return nil, err
	}
	engine, release, err := acquireEngine(startup, dir, cfg.ModulesDir, string(engineOptions))
	if err != nil {
		reportConnectFailure(cfg.ObserveFailure, err)
		return nil, err
	}
	timeout := cfg.AcquireTimeout
	if timeout == 0 {
		timeout = defaultAcquireTimeout
	}
	pool, err := engine.pool.Pool.Lease(postgresql.LeaseOptions{
		AcquireTimeout: timeout, ObserveFailure: failureObserver(cfg.ObserveFailure), Int8AsString: cfg.Int8AsString,
		ColumnDecoders: cfg.ColumnDecoders,
	}, release)
	if err != nil {
		return nil, errors.Join(err, release())
	}
	return &EmbeddedPool{Pool: &Pool{Pool: pool}, dataDirectory: dir}, nil
}

func openEngine(ctx context.Context, dir, modules, options string) (*sharedEngine, error) {
	release, err := lockDirectory(dir)
	if err != nil {
		return nil, err
	}
	private, err := socketDirectory()
	if err != nil {
		_ = release()
		return nil, ErrEngine
	}
	endEngine, err := startEngine(ctx, modules, dir, filepath.Join(private, socketFile), options)
	if err != nil {
		_ = os.RemoveAll(private)
		_ = release()
		return nil, err
	}
	cleanup := func() error {
		return errors.Join(endEngine(), os.RemoveAll(private), release())
	}
	address := url.URL{Scheme: "postgresql", Host: "localhost", User: url.User("postgres"), Path: "/postgres"}
	wire := url.Values{"host": {private}, "port": {"5432"}, "pool_max_conns": {"1"},
		"pool_min_conns": {"0"}, "default_query_exec_mode": {"describe_exec"}, "sslmode": {"disable"}}
	address.RawQuery = wire.Encode()
	pool, err := openPool(ctx, address.String(), Config{})
	if err != nil {
		_ = cleanup()
		return nil, err
	}
	return &sharedEngine{pool: pool, stop: cleanup}, nil
}

// DataDirectory returns the canonical database directory or MemoryDirectory.
func (p *EmbeddedPool) DataDirectory() string { return p.dataDirectory }

func socketDirectory() (string, error) {
	root, err := filepath.Abs(os.TempDir())
	if err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp(root, "go-pglite-")
	if err != nil {
		return "", err
	}
	// Leave room for the terminator in sockaddr_un's 104-byte path on macOS.
	if len(filepath.Join(dir, socketFile)) < 104 {
		return dir, nil
	}
	if err := os.Remove(dir); err != nil {
		return "", err
	}
	return os.MkdirTemp("/tmp", "go-pglite-")
}

func (p *EmbeddedPool) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return lifecycle.Register(bindings, p, "the local PGlite engine accepts a query")
}

func resolveDirectory(raw string) (string, error) {
	if raw == MemoryDirectory {
		return raw, nil
	}
	if strings.TrimSpace(raw) == "" || strings.ContainsRune(raw, 0) || strings.Contains(raw, "://") {
		return "", ErrConfig
	}
	path, err := filepath.Abs(raw)
	if err != nil || os.MkdirAll(path, 0700) != nil {
		return "", ErrConfig
	}
	dir, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", ErrConfig
	}
	return dir, nil
}

func lockDirectory(dir string) (func() error, error) {
	if dir == MemoryDirectory {
		return func() error { return nil }, nil
	}
	lease := flock.New(dir + ".go-pglite.lock")
	locked, err := lease.TryLock()
	if err != nil {
		return nil, ErrConfig
	}
	if !locked {
		return nil, ErrDirectoryInUse
	}
	return lease.Close, nil
}

func startEngine(startup context.Context, modules, data, socket, options string) (func() error, error) {
	life, cancel := context.WithCancel(context.Background())
	command := exec.CommandContext(life, "node", "--input-type=module", "-e", engineSource, data, socket, options)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "NO_COLOR=1"}
	command.Stderr = io.Discard
	command.WaitDelay = 5 * time.Second
	input, err := command.StdinPipe()
	if err != nil {
		cancel()
		return nil, ErrEngine
	}
	command.Cancel = input.Close
	output, err := command.StdoutPipe()
	if err != nil || command.Start() != nil {
		_ = input.Close()
		cancel()
		return nil, ErrEngine
	}
	ready := make(chan bool, 1)
	done := make(chan error, 1)
	go func() {
		var marker [6]byte
		_, err := io.ReadFull(output, marker[:])
		ready <- err == nil && string(marker[:]) == "ready\n"
		_, _ = io.Copy(io.Discard, output)
		done <- command.Wait()
	}()
	closeEngine := func() error {
		cancel()
		if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
			return ErrEngine
		}
		return nil
	}
	select {
	case started := <-ready:
		if started {
			return closeEngine, nil
		}
		_ = closeEngine()
		return nil, ErrEngine
	case <-startup.Done():
		_ = closeEngine()
		return nil, startup.Err()
	}
}
