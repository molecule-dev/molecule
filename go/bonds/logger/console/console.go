// Package console writes structured log events using log/slog.
package console

import (
	"context"
	"io"
	"log/slog"
	"os"

	"github.com/molecule-dev/molecule/go/core/logger"
)

// Provider wraps a standard structured log handler.
type Provider struct{ output *slog.Logger }

var _ logger.Logger = (*Provider)(nil)

// New runs a text or JSON console logger. Nil output selects stderr.
func New(output io.Writer, minimum logger.Level, json bool) *Provider {
	if output == nil {
		output = os.Stderr
	}
	configuration := &slog.HandlerOptions{Level: slog.Level(minimum)}
	var handler slog.Handler
	if json {
		handler = slog.NewJSONHandler(output, configuration)
	} else {
		handler = slog.NewTextHandler(output, configuration)
	}
	return &Provider{output: slog.New(handler)}
}

// Log emits the supplied fields at the requested level.
func (p *Provider) Log(ctx context.Context, level logger.Level, message string, fields ...logger.Field) {
	attributes := make([]slog.Attr, len(fields))
	for i, field := range fields {
		attributes[i] = slog.Any(field.Key, field.Value)
	}
	p.output.LogAttrs(ctx, slog.Level(level), message, attributes...)
}
