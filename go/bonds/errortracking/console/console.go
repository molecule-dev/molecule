// Package console reports errors through a bonded structured logger.
package console

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/bonds/errortracking/internal/report"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Provider struct {
	log      logger.Logger
	defaults report.Defaults
}

var _ errortracking.Provider = (*Provider)(nil)

func New(log logger.Logger) (*Provider, error) {
	if log == nil {
		return nil, errors.New("error tracking console: logger required")
	}
	return &Provider{log: log}, nil
}

func (p *Provider) fields(metadata errortracking.Context) []logger.Field {
	value := p.defaults.Context(metadata)
	var fields []logger.Field
	if value.Tags != nil {
		fields = append(fields, logger.Field{Key: "tags", Value: value.Tags})
	}
	if value.User != nil {
		fields = append(fields, logger.Field{Key: "user", Value: value.User})
	}
	if value.Extra != nil {
		fields = append(fields, logger.Field{Key: "extra", Value: value.Extra})
	}
	if value.Request != nil {
		fields = append(fields, logger.Field{Key: "request", Value: value.Request})
	}
	return fields
}

func (p *Provider) CaptureException(ctx context.Context, value any, metadata errortracking.Context) string {
	if ctx.Err() != nil {
		return ""
	}
	id := uuid.New()
	fields := append(p.fields(metadata), logger.Field{Key: "eventId", Value: id}, logger.Field{Key: "error", Value: value})
	p.log.Log(ctx, logger.Error, "error-tracking: exception captured", fields...)
	return id
}

func (p *Provider) CaptureMessage(ctx context.Context, message string, level errortracking.Level, metadata errortracking.Context) string {
	if ctx.Err() != nil {
		return ""
	}
	var severity logger.Level
	switch level {
	case errortracking.Fatal, errortracking.Error:
		severity = logger.Error
	case errortracking.Warning:
		severity = logger.Warn
	case errortracking.Debug:
		severity = logger.Debug
	default:
		severity, level = logger.Info, errortracking.Info
	}
	id := uuid.New()
	fields := append(p.fields(metadata), logger.Field{Key: "eventId", Value: id}, logger.Field{Key: "message", Value: message}, logger.Field{Key: "level", Value: level})
	p.log.Log(ctx, severity, "error-tracking: message captured", fields...)
	return id
}

func (p *Provider) SetUser(user *errortracking.User) { p.defaults.SetUser(user) }
func (*Provider) Flush(context.Context) bool         { return true }
