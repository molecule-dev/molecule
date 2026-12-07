// Package loglevel provides named console loggers with an adjustable level.
package loglevel

import (
	"context"
	"fmt"
	"io"
	"sync"
	"sync/atomic"

	"github.com/molecule-dev/molecule/go/bonds/logger/console"
	"github.com/molecule-dev/molecule/go/core/logger"
)

const defaultName = "molecule"

// Factory caches loggers by name within an application.
type Factory struct {
	mu      sync.Mutex
	loggers map[string]*Provider
	sink    logger.Logger
}

// NewFactory writes console lines to output. Nil selects stderr.
func NewFactory(output io.Writer) *Factory {
	return &Factory{loggers: make(map[string]*Provider), sink: console.New(output, logger.Trace, false)}
}

type Options struct {
	Name  string
	Level *logger.Level
}

type Provider struct {
	minimum atomic.Int32
	sink    logger.Logger
}

var _ logger.Logger = (*Provider)(nil)

// New obtains a named instance and atomically applies its minimum level.
func (f *Factory) New(options Options) (*Provider, error) {
	name := options.Name
	if name == "" {
		name = defaultName
	}
	minimum := logger.Trace
	if options.Level != nil {
		minimum = *options.Level
	}
	if !minimum.Valid() {
		return nil, fmt.Errorf("loglevel: invalid log level %d", minimum)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	provider := f.loggers[name]
	if provider == nil {
		provider = &Provider{sink: f.sink}
		f.loggers[name] = provider
	}
	provider.minimum.Store(int32(minimum))
	return provider, nil
}

func (p *Provider) Level() logger.Level { return logger.Level(p.minimum.Load()) }

func (p *Provider) SetLevel(level logger.Level) error {
	if !level.Valid() {
		return fmt.Errorf("loglevel: invalid log level %d", level)
	}
	p.minimum.Store(int32(level))
	return nil
}

func (p *Provider) Log(ctx context.Context, level logger.Level, message string, fields ...logger.Field) {
	if logger.Enabled(level, p.Level()) {
		p.sink.Log(ctx, level, message, fields...)
	}
}
