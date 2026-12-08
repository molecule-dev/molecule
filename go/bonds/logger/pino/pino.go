// Package pino emits Pino-compatible structured log records.
package pino

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"slices"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/logger/internal/structured"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type Target struct {
	Writer  io.Writer
	Minimum *logger.Level
}

type Options struct {
	Name        string
	Minimum     *logger.Level
	Pretty      bool
	Transport   []Target
	Destination io.Writer
	Clock       func() time.Time
	OnError     func(error)
}

type target struct {
	writer  io.Writer
	minimum logger.Level
}

type pipeline struct {
	mu      sync.Mutex
	name    string
	minimum logger.Level
	pretty  bool
	targets []target
	now     func() time.Time
	onError func(error)
	host    string
	pid     int
}

type Provider struct {
	shared   *pipeline
	bindings []logger.Field
}

var _ logger.Logger = (*Provider)(nil)

var defaultProvider = sync.OnceValue(func() *Provider {
	provider, err := New(Options{Pretty: os.Getenv("NODE_ENV") != "production"})
	if err != nil {
		panic(err)
	}
	return provider
})

// Default returns the process logger, configured lazily from NODE_ENV.
// Child loggers inherit its transports and level policy.
func Default() *Provider { return defaultProvider() }

func New(options Options) (*Provider, error) {
	minimum := logger.Trace
	if options.Minimum != nil {
		minimum = *options.Minimum
	}
	if !minimum.Valid() {
		return nil, fmt.Errorf("pino: invalid log level %d", minimum)
	}
	now := options.Clock
	if now == nil {
		now = time.Now
	}
	host, _ := os.Hostname()
	p := &pipeline{
		name: options.Name, minimum: minimum, pretty: options.Pretty, now: now,
		host: host, pid: os.Getpid(), onError: options.OnError,
	}
	switch {
	case options.Destination != nil:
		p.pretty = false
		p.targets = []target{{writer: options.Destination, minimum: minimum}}
	case options.Pretty || options.Transport == nil:
		p.targets = []target{{writer: os.Stdout, minimum: minimum}}
	default:
		for _, destination := range options.Transport {
			level := minimum
			if destination.Minimum != nil {
				level = *destination.Minimum
			}
			if !level.Valid() || destination.Writer == nil {
				return nil, fmt.Errorf("pino: transport needs a writer and valid log level")
			}
			p.targets = append(p.targets, target{writer: destination.Writer, minimum: level})
		}
	}
	return &Provider{shared: p}, nil
}

func (p *Provider) Child(bindings ...logger.Field) *Provider {
	return &Provider{shared: p.shared, bindings: append(slices.Clone(p.bindings), bindings...)}
}

// LogArgs preserves Pino's message and context-object patterns.
func (p *Provider) LogArgs(ctx context.Context, level logger.Level, args ...any) {
	if len(args) == 0 {
		return
	}
	contextFields := func(value any) ([]logger.Field, string, bool) {
		if failure, ok := structured.ErrorValue(value); ok {
			return []logger.Field{{Key: "err", Value: failure}}, failure.Message, true
		}
		fields, ok := structured.ContextFields(value)
		return fields, "", ok
	}
	if len(args) == 2 {
		if message, ok := args[0].(string); ok {
			if fields, _, ok := contextFields(args[1]); ok {
				p.Log(ctx, level, message, fields...)
				return
			}
		}
	}
	if fields, message, ok := contextFields(args[0]); ok {
		if len(args) == 1 && message == "" {
			p.log(level, nil, fields)
			return
		}
		if len(args) > 1 {
			message = structured.ConsoleArguments(args[1:]...)
		}
		p.Log(ctx, level, message, fields...)
		return
	}
	p.Log(ctx, level, structured.ConsoleArguments(args...))
}

func (p *Provider) Log(_ context.Context, level logger.Level, message string, fields ...logger.Field) {
	p.log(level, &message, fields)
}

func (p *Provider) log(level logger.Level, message *string, fields []logger.Field) {
	shared := p.shared
	if !logger.Enabled(level, shared.minimum) {
		return
	}
	record := structured.Fields(p.bindings, fields)
	now := shared.now()
	var line []byte
	if shared.pretty {
		delete(record, "pid")
		delete(record, "hostname")
		text := ""
		if message != nil {
			text = *message
		} else if json.Unmarshal(record["msg"], &text) == nil {
			delete(record, "msg")
		}
		pretty := fmt.Sprintf("[%s] %s: %s", now.Format("15:04:05"), level.String(), text)
		if len(record) > 0 {
			pretty += " " + string(structured.Encode(record))
		}
		line = []byte(pretty + "\n")
	} else {
		// Molecule and Pino both space adjacent levels by a fixed amount.
		record["level"] = structured.Encode(int(level)*5/2 + 30)
		record["time"] = structured.Encode(now.UnixMilli())
		record["pid"] = structured.Encode(shared.pid)
		record["hostname"] = structured.Encode(shared.host)
		if message != nil {
			record["msg"] = structured.Encode(*message)
		}
		if shared.name != "" {
			record["name"] = structured.Encode(shared.name)
		}
		line = append(structured.Encode(record), '\n')
	}
	var failures []error
	shared.mu.Lock()
	for _, target := range shared.targets {
		if logger.Enabled(level, target.minimum) {
			n, err := target.writer.Write(line)
			if err == nil && n != len(line) {
				err = io.ErrShortWrite
			}
			if err != nil {
				failures = append(failures, err)
			}
		}
	}
	shared.mu.Unlock()
	if shared.onError != nil {
		for _, err := range failures {
			shared.onError(err)
		}
	}
}
