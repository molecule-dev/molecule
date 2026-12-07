// Package axiom mirrors structured Go log messages to Axiom's buffered ingest API.
package axiom

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/logger/console"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/internal/axiomwire"
)

type FieldsMode string

const (
	JSONFields   FieldsMode = "json"
	ObjectFields FieldsMode = "object"
)

type IngestConfig = axiomwire.Config

type Config struct {
	IngestConfig
	Minimum         logger.Level
	Fields          FieldsMode
	Inner           logger.Logger
	SuppressConsole bool
	Clock           func() time.Time
}

type Provider struct {
	queue  *axiomwire.Ingester
	config Config
}

var _ logger.Logger = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.Token == "" {
		cfg.Token = os.Getenv("AXIOM_TOKEN")
	}
	if cfg.Dataset == "" {
		cfg.Dataset = os.Getenv("AXIOM_DATASET")
	}
	if cfg.Organization == "" {
		cfg.Organization = os.Getenv("AXIOM_ORG_ID")
	}
	if cfg.EdgeURL == "" && cfg.Endpoint == "" {
		cfg.EdgeURL = os.Getenv("AXIOM_EDGE_URL")
	}
	if cfg.Environment == "" {
		cfg.Environment = os.Getenv("NODE_ENV")
	}
	if cfg.Fields == "" {
		cfg.Fields = JSONFields
	}
	if cfg.Fields != JSONFields && cfg.Fields != ObjectFields {
		return nil, errors.New("axiom logger: invalid structured field mode")
	}
	if cfg.Inner == nil && !cfg.SuppressConsole {
		cfg.Inner = console.New(os.Stderr, logger.Trace, false)
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	queue, err := axiomwire.New(cfg.IngestConfig)
	if err != nil {
		return nil, err
	}
	return &Provider{queue, cfg}, nil
}

func (p *Provider) Enabled() bool { return p.queue != nil }

func (p *Provider) Log(ctx context.Context, level logger.Level, message string, fields ...logger.Field) {
	if p.config.Inner != nil {
		p.config.Inner.Log(ctx, level, message, fields...)
	}
	if !p.Enabled() || level < p.config.Minimum || level >= logger.Silent {
		return
	}
	payload := analytics.Properties{"_time": p.config.Clock().UTC().Format("2006-01-02T15:04:05.000Z"), "kind": "log", "level": levelName(level), "message": message}
	if len(fields) != 0 {
		properties := make(map[string]any, len(fields))
		for _, field := range fields {
			properties[field.Key] = field.Value
		}
		if p.config.Fields == ObjectFields {
			payload["fields"] = properties
		} else {
			data, err := json.Marshal(properties)
			if err != nil {
				data = []byte("{}")
			}
			payload["fields"] = string(data)
		}
	}
	p.queue.Enqueue(payload)
}

func (p *Provider) Flush(ctx context.Context) error {
	if p.queue == nil {
		return nil
	}
	return p.queue.Flush(ctx)
}

func (p *Provider) Shutdown(ctx context.Context) error {
	if p.queue == nil {
		return nil
	}
	return p.queue.Shutdown(ctx)
}

func (p *Provider) Stats() axiomwire.Stats {
	if p.queue == nil {
		return axiomwire.Stats{}
	}
	return p.queue.Stats()
}

func levelName(level logger.Level) string {
	switch {
	case level >= logger.Error:
		return "error"
	case level >= logger.Warn:
		return "warn"
	case level >= logger.Info:
		return "info"
	case level >= logger.Debug:
		return "debug"
	default:
		return "trace"
	}
}
