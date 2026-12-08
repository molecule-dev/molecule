// Package aitools provides application-scoped tools and deferred model schemas.
package aitools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/ai"
)

var (
	ErrUnavailable = errors.New("tool is unavailable in the current mode")
	ErrInput       = errors.New("tool arguments are invalid")
	ErrScope       = errors.New("tool path is outside the approved project scope")
	ErrFile        = errors.New("tool could not read the requested file")
)

type Tool struct {
	Schema ai.Tool
	Run    func(context.Context, json.RawMessage) (any, error)
}

type CatalogOptions struct {
	Available    func() []Tool
	InitialNames []string
	LoadedNames  []string
	OnLoad       func([]string)
}

type Catalog struct {
	available func() []Tool
	initial   map[string]struct{}
	onLoad    func([]string)
	mu        sync.Mutex
	loaded    []string
}

const loaderName = "load_tools"

var toolName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$`)

// NewCatalog takes tools already filtered by the current application's permissions.
// Restored names only affect which allowed schemas are presented to the model.
func NewCatalog(options CatalogOptions) *Catalog {
	initial := make(map[string]struct{}, len(options.InitialNames))
	for _, name := range options.InitialNames {
		initial[name] = struct{}{}
	}
	loaded := []string{}
	for _, name := range options.LoadedNames {
		if toolName.MatchString(name) && name != loaderName && !slices.Contains(loaded, name) {
			loaded = append(loaded, name)
		}
	}
	return &Catalog{available: options.Available, initial: initial, loaded: loaded, onLoad: options.OnLoad}
}

func (c *Catalog) allowed() []Tool {
	if c.available == nil {
		return nil
	}
	var result []Tool
	found := map[string]struct{}{}
	for _, tool := range c.available() {
		name := tool.Schema.Name
		if _, exists := found[name]; exists || name == loaderName || !toolName.MatchString(name) || tool.Run == nil || !json.Valid(tool.Schema.Schema) {
			continue
		}
		found[name] = struct{}{}
		result = append(result, tool)
	}
	return result
}

// Select returns the current initial and discovered schemas in stable load order.
func (c *Catalog) Select() []ai.Tool {
	tools := c.allowed()
	byName := make(map[string]ai.Tool, len(tools))
	result := make([]ai.Tool, 0, len(tools)+1)
	var summaries []string
	for _, tool := range tools {
		schema := tool.Schema
		schema.Schema = bytes.Clone(schema.Schema)
		byName[schema.Name] = schema
		if _, initial := c.initial[schema.Name]; initial {
			result = append(result, schema)
		} else if len(summaries) < 128 {
			description, _, _ := strings.Cut(schema.Description, "\n")
			summaries = append(summaries, schema.Name+": "+trimUTF8(description, 160))
		}
	}
	loader := ai.Tool{Name: loaderName, Description: "Load available tool schemas by exact name. Loading does not run tools.",
		Schema: json.RawMessage(`{"type":"object","properties":{"names":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":32}},"required":["names"],"additionalProperties":false}`)}
	if len(summaries) != 0 {
		loader.Description += " Available tools: " + strings.Join(summaries, "; ")
	}
	result = append(result, loader)
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, name := range c.loaded {
		if tool, ok := byName[name]; ok {
			if _, initial := c.initial[name]; !initial {
				result = append(result, tool)
			}
		}
	}
	return result
}

type Loaded struct {
	Names   []string `json:"loaded"`
	Message string   `json:"message"`
}

// Call rechecks the current permitted tools and never runs a tool through discovery.
func (c *Catalog) Call(ctx context.Context, name string, input json.RawMessage) (any, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	registered := c.allowed()
	if name == loaderName {
		var request struct {
			Names []string `json:"names"`
		}
		if parse(input, &request) != nil || len(request.Names) == 0 || len(request.Names) > 32 {
			return nil, ErrInput
		}
		permitted := map[string]bool{}
		for _, tool := range registered {
			permitted[tool.Schema.Name] = true
		}
		unique := []string{}
		for _, requested := range request.Names {
			if !permitted[requested] {
				return nil, ErrUnavailable
			}
			if !slices.Contains(unique, requested) {
				unique = append(unique, requested)
			}
		}
		c.mu.Lock()
		for _, requested := range unique {
			if !slices.Contains(c.loaded, requested) {
				c.loaded = append(c.loaded, requested)
			}
		}
		loaded := slices.Clone(c.loaded)
		c.mu.Unlock()
		if c.onLoad != nil {
			c.onLoad(loaded)
		}
		return Loaded{Names: unique, Message: "Schemas loaded. Call these tools with their declared arguments."}, nil
	}
	_, initial := c.initial[name]
	c.mu.Lock()
	loaded := slices.Contains(c.loaded, name)
	c.mu.Unlock()
	if !initial && !loaded {
		return nil, ErrUnavailable
	}
	for _, tool := range registered {
		if tool.Schema.Name == name {
			return tool.Run(ctx, input)
		}
	}
	return nil, ErrUnavailable
}

func parse(raw json.RawMessage, destination any) error {
	if len(raw) > 1<<20 || len(bytes.TrimSpace(raw)) == 0 || bytes.TrimSpace(raw)[0] != '{' {
		return ErrInput
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil || decoder.Decode(new(any)) != io.EOF {
		return ErrInput
	}
	return nil
}

func trimUTF8(value string, maximum int) string {
	if len(value) <= maximum {
		return value
	}
	for maximum > 0 && !utf8.RuneStart(value[maximum]) {
		maximum--
	}
	return value[:maximum]
}
