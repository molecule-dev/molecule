// Package axiom mirrors structured Go log messages to Axiom's buffered ingest API.
package axiom

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"reflect"
	"slices"
	"strings"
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
	DisableIngest   bool
	Clock           func() time.Time
}

type Provider struct {
	queue   *axiomwire.Ingester
	inner   logger.Logger
	minimum logger.Level
	fields  FieldsMode
	clock   func() time.Time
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
	provider := &Provider{inner: cfg.Inner, minimum: cfg.Minimum, fields: cfg.Fields, clock: cfg.Clock}
	if !cfg.DisableIngest {
		queue, err := axiomwire.New(cfg.IngestConfig)
		if err != nil {
			return nil, err
		}
		provider.queue = queue
	}
	return provider, nil
}

func (*Provider) String() string { return "Axiom logger" }

func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Enabled() bool { return p != nil && p.queue != nil }

func (p *Provider) Log(ctx context.Context, level logger.Level, message string, fields ...logger.Field) {
	if p.inner != nil {
		p.inner.Log(ctx, level, message, fields...)
	}
	if !p.Enabled() || level < p.minimum || level >= logger.Silent {
		return
	}
	payload := analytics.Properties{"_time": p.clock().UTC().Format("2006-01-02T15:04:05.000Z"), "kind": "log", "level": levelName(level), "message": message}
	if len(fields) != 0 {
		properties := make(map[string]any, len(fields))
		for _, field := range fields {
			properties[field.Key] = field.Value
		}
		if p.fields == ObjectFields {
			payload["fields"] = properties
		} else {
			data, err := axiomwire.SafeStringify(properties)
			if err != nil {
				data = []byte("{}")
			}
			payload["fields"] = string(data)
		}
	}
	p.queue.Enqueue(payload)
}

// SplitLogArgs maps unstructured log arguments to the Axiom message and field shape.
func SplitLogArgs(args ...any) (string, map[string]any) {
	var words []string
	var logErrors []error
	var extra []any
	fields := make(map[string]any)
	for _, argument := range args {
		switch value := argument.(type) {
		case error:
			if reflected := reflect.ValueOf(value); reflected.Kind() != reflect.Pointer || !reflected.IsNil() {
				logErrors = append(logErrors, value)
			}
		case string, bool, json.Number, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
			words = append(words, fmt.Sprint(value))
		case map[string]any:
			maps.Copy(fields, value)
		case analytics.Properties:
			maps.Copy(fields, value)
		default:
			extra = append(extra, value)
		}
	}
	if len(logErrors) == 1 {
		fields["error"] = logErrors[0]
		if len(words) == 0 {
			words = append(words, logErrors[0].Error())
		}
	} else if len(logErrors) > 1 {
		fields["errors"] = logErrors
	}
	if len(extra) > 0 {
		fields["args"] = extra
	}
	return strings.Join(words, " "), fields
}

// LogArgs adapts mixed arguments to the typed Go Logger contract.
func (p *Provider) LogArgs(ctx context.Context, level logger.Level, args ...any) {
	message, properties := SplitLogArgs(args...)
	fields := make([]logger.Field, 0, len(properties))
	for _, key := range slices.Sorted(maps.Keys(properties)) {
		fields = append(fields, logger.Field{Key: key, Value: properties[key]})
	}
	p.Log(ctx, level, message, fields...)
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
