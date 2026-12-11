package logger

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync/atomic"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// ParseLevel resolves a named level. The default for an invalid name is Info.
func ParseLevel(name string) (Level, bool) {
	switch strings.ToLower(name) {
	case "trace":
		return Trace, true
	case "debug":
		return Debug, true
	case "info":
		return Info, true
	case "warn":
		return Warn, true
	case "error":
		return Error, true
	case "silent":
		return Silent, true
	default:
		return Info, false
	}
}

func (l Level) String() string {
	switch l {
	case Trace:
		return "trace"
	case Debug:
		return "debug"
	case Info:
		return "info"
	case Warn:
		return "warn"
	case Error:
		return "error"
	case Silent:
		return "silent"
	default:
		return fmt.Sprintf("level(%d)", int(l))
	}
}

func (l Level) Valid() bool {
	switch l {
	case Trace, Debug, Info, Warn, Error, Silent:
		return true
	default:
		return false
	}
}

// Enabled tests whether a message meets a filter. Silent always suppresses it.
func Enabled(message, minimum Level) bool {
	return message.Valid() && message != Silent && minimum != Silent && message >= minimum
}

// Proxy forwards events to the current logger in an application's registry.
// The environment default is resolved on first use, after app configuration.
// A Proxy must not be copied.
type Proxy struct {
	registry    *bond.Registry
	fallback    *consoleFallback
	minimum     atomic.Int32
	bondDefault bool
}

type consoleFallback struct{ log *slog.Logger }

func (c *consoleFallback) Log(ctx context.Context, level Level, message string, fields ...Field) {
	attrs := make([]slog.Attr, len(fields))
	for i, field := range fields {
		attrs[i] = slog.Any(field.Key, field.Value)
	}
	c.log.LogAttrs(ctx, slog.Level(level), message, attrs...)
}

var _ Logger = (*Proxy)(nil)

// NewProxy uses stderr for fallback logging when output is nil.
func NewProxy(registry *bond.Registry, output io.Writer) *Proxy {
	if registry == nil {
		registry = new(bond.Registry)
	}
	if output == nil {
		output = os.Stderr
	}
	handler := slog.NewTextHandler(output, &slog.HandlerOptions{Level: slog.Level(Trace)})
	return &Proxy{registry: registry, fallback: &consoleFallback{log: slog.New(handler)}}
}

// NewBondProxy follows the registered logger on each call. Its console fallback
// reads LOG_LEVEL when it logs, so application configuration can arrive later.
func NewBondProxy(registry *bond.Registry, output io.Writer) Logger {
	proxy := NewProxy(registry, output)
	proxy.bondDefault = true
	return proxy
}

const encodedLevelOffset = 128

func (p *Proxy) Level() Level {
	encoded := p.minimum.Load()
	if encoded == 0 {
		level, _ := ParseLevel(os.Getenv("LOG_LEVEL"))
		if p.bondDefault {
			return level
		}
		p.minimum.CompareAndSwap(0, int32(level)+encodedLevelOffset)
		encoded = p.minimum.Load()
	}
	return Level(encoded - encodedLevelOffset)
}

func (p *Proxy) SetLevel(level Level) error {
	if !level.Valid() {
		return fmt.Errorf("logger: invalid log level %d", level)
	}
	p.minimum.Store(int32(level) + encodedLevelOffset)
	return nil
}

func (p *Proxy) SetLogger(provider Logger) error {
	if proxy, ok := provider.(*Proxy); ok && proxy == p {
		return fmt.Errorf("logger: cannot route a proxy to itself")
	}
	return bond.Replace(p.registry, Category, provider)
}

func (p *Proxy) ResetLogger() error {
	return bond.Replace[Logger](p.registry, Category, p.fallback)
}

func (p *Proxy) HasLogger() bool {
	provider, ok := bond.Get[Logger](p.registry, Category)
	if !ok {
		return false
	}
	if _, fallback := provider.(*consoleFallback); fallback {
		return false
	}
	return true
}

func (p *Proxy) Log(ctx context.Context, level Level, message string, fields ...Field) {
	if !p.bondDefault && !Enabled(level, p.Level()) {
		return
	}
	provider, ok := bond.Get[Logger](p.registry, Category)
	if !ok {
		provider = p.fallback
	} else if proxy, ok := provider.(*Proxy); ok && proxy == p {
		provider = p.fallback
	}
	if provider == p.fallback && p.bondDefault && !Enabled(level, p.Level()) {
		return
	}
	provider.Log(ctx, level, message, fields...)
}
