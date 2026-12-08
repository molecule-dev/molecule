// Package winston provides Winston-compatible JSON and console transports.
package winston

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/logger/internal/structured"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type Transport struct {
	Type     string
	Minimum  *logger.Level
	Writer   io.Writer
	Filename string
	Endpoint string
	Client   *http.Client
}

func (Transport) String() string     { return "Winston transport configuration" }
func (t Transport) GoString() string { return t.String() }

type Options struct {
	Minimum    *logger.Level
	Format     string
	Transports []Transport
	Clock      func() time.Time
	OnError    func(error)
	Color      bool
}

func (Options) String() string     { return "Winston logger configuration" }
func (o Options) GoString() string { return o.String() }

type destination struct {
	minimum logger.Level
	writer  io.Writer
	closer  io.Closer
	client  *http.Client
	url     *url.URL
}

type Provider struct {
	mu      sync.Mutex
	closed  bool
	minimum logger.Level
	console bool
	color   bool
	outputs []destination
	now     func() time.Time
	onError func(error)
}

var _ logger.Logger = (*Provider)(nil)

var defaultProvider = sync.OnceValue(func() logger.Logger {
	provider, err := New(Options{Format: "console"})
	if err != nil {
		panic(err)
	}
	return provider
})

// Default returns the shared trace-enabled console logger.
func Default() logger.Logger { return defaultProvider() }

func New(options Options) (*Provider, error) {
	minimum := logger.Trace
	if options.Minimum != nil {
		minimum = *options.Minimum
	}
	if !minimum.Valid() {
		return nil, fmt.Errorf("winston: invalid log level %d", minimum)
	}
	now := options.Clock
	if now == nil {
		now = time.Now
	}
	provider := &Provider{minimum: minimum, console: options.Format == "console", color: options.Color, now: now, onError: options.OnError}
	transports := options.Transports
	if transports == nil {
		transports = []Transport{{Type: "console"}}
	}
	for _, transport := range transports {
		dest, err := newDestination(transport, minimum)
		if err != nil {
			return nil, errors.Join(err, provider.Close())
		}
		provider.outputs = append(provider.outputs, dest)
	}
	return provider, nil
}

func newDestination(config Transport, parent logger.Level) (destination, error) {
	result := destination{minimum: parent}
	if config.Minimum != nil {
		result.minimum = *config.Minimum
	}
	if !result.minimum.Valid() {
		return destination{}, fmt.Errorf("winston: invalid transport log level")
	}
	switch config.Type {
	case "file":
		file, err := os.OpenFile(config.Filename, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
		if err != nil {
			return destination{}, err
		}
		result.writer, result.closer = file, file
	case "http":
		endpoint, err := url.Parse(config.Endpoint)
		if err != nil || endpoint.Hostname() == "" || endpoint.User != nil || endpoint.Fragment != "" || endpoint.Opaque != "" ||
			(endpoint.Scheme != "http" && endpoint.Scheme != "https") {
			return destination{}, fmt.Errorf("winston: HTTP transport requires an HTTP or HTTPS endpoint")
		}
		ip := net.ParseIP(endpoint.Hostname())
		if endpoint.Scheme == "http" && !strings.EqualFold(endpoint.Hostname(), "localhost") && (ip == nil || !ip.IsLoopback()) {
			return destination{}, errors.New("winston: HTTP transport requires HTTPS outside loopback")
		}
		var client http.Client
		if config.Client != nil {
			client = *config.Client
		}
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		result.url, result.client = endpoint, &client
	case "stream":
		if config.Writer == nil {
			return destination{}, fmt.Errorf("winston: stream transport requires a writer")
		}
		result.writer = config.Writer
	default:
		result.writer = config.Writer
		if result.writer == nil {
			result.writer = os.Stderr
		}
	}
	return result, nil
}

func (d destination) write(ctx context.Context, json, line []byte) error {
	if d.url == nil {
		written, err := d.writer.Write(line)
		if err == nil && written != len(line) {
			return io.ErrShortWrite
		}
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, d.url.String(), bytes.NewReader(json))
	if err != nil {
		return errors.New("winston: could not construct HTTP transport request")
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := d.client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("winston: HTTP transport request failed")
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("winston: HTTP transport returned status %d", response.StatusCode)
	}
	if _, err := io.Copy(io.Discard, io.LimitReader(response.Body, 4096)); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("winston: HTTP transport response failed")
	}
	return nil
}

// LogArgs preserves Winston's error and context-object patterns.
func (p *Provider) LogArgs(ctx context.Context, level logger.Level, args ...any) {
	if len(args) == 0 {
		return
	}
	if len(args) == 1 {
		if failure, ok := structured.ErrorValue(args[0]); ok {
			p.Log(ctx, level, failure.Message, logger.Field{Key: "stack", Value: failure.Stack})
			return
		}
	}
	if len(args) == 2 {
		if message, ok := args[0].(string); ok {
			if failure, ok := structured.ErrorValue(args[1]); ok {
				p.Log(ctx, level, message+" "+failure.Message, logger.Field{Key: "stack", Value: failure.Stack})
				return
			}
			if fields, ok := structured.ContextFields(args[1]); ok {
				for _, field := range fields {
					if suffix, ok := field.Value.(string); field.Key == "message" && ok && suffix != "" {
						message += " " + suffix
					}
				}
				p.Log(ctx, level, message, fields...)
				return
			}
		}
	}
	p.Log(ctx, level, structured.ConsoleArguments(args...))
}

func (p *Provider) Log(ctx context.Context, level logger.Level, message string, fields ...logger.Field) {
	if !logger.Enabled(level, logger.Trace) || p.minimum == logger.Silent {
		return
	}
	name := level.String()
	if level == logger.Trace {
		name = "silly"
	}
	now := p.now()
	record := structured.Fields(nil, fields)
	var pretty []byte
	if p.console {
		label := name
		if p.color {
			label = color(level) + label + "\x1b[0m"
		}
		line := now.Format("15:04:05") + " " + label + ": " + message
		var stack string
		encodedStack := record["stack"]
		delete(record, "stack")
		if len(record) > 0 {
			line += " " + string(structured.Encode(record))
		}
		if encodedStack != nil {
			record["stack"] = encodedStack
			if json.Unmarshal(encodedStack, &stack) == nil && stack != "" {
				line += "\n" + stack
			}
		}
		pretty = []byte(line + "\n")
	}
	record["level"] = structured.Encode(name)
	record["message"] = structured.Encode(message)
	record["timestamp"] = structured.Encode(now.UTC().Format("2006-01-02T15:04:05.000Z"))
	json := structured.Encode(record)
	if pretty == nil {
		pretty = append(json, '\n')
	}
	var failures []error
	p.mu.Lock()
	if !p.closed {
		for _, output := range p.outputs {
			if logger.Enabled(level, output.minimum) {
				if err := output.write(ctx, json, pretty); err != nil {
					failures = append(failures, err)
				}
			}
		}
	}
	p.mu.Unlock()
	if p.onError != nil {
		for _, err := range failures {
			p.onError(err)
		}
	}
}

func color(level logger.Level) string {
	switch level {
	case logger.Error:
		return "\x1b[31m"
	case logger.Warn:
		return "\x1b[33m"
	case logger.Info:
		return "\x1b[32m"
	case logger.Debug:
		return "\x1b[34m"
	default:
		return "\x1b[35m"
	}
}

func (p *Provider) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	p.closed = true
	var failures []error
	for _, output := range p.outputs {
		if output.closer != nil {
			failures = append(failures, output.closer.Close())
		}
	}
	return errors.Join(failures...)
}
