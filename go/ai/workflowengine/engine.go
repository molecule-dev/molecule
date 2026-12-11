// Package workflowengine executes bounded, declarative workflows using application bonds.
package workflowengine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

type StepType string

const (
	ConditionType StepType = "condition"
	ActionType    StepType = "action"
	DelayType     StepType = "delay"
	HTTPType      StepType = "http"
	AIPromptType  StepType = "ai_prompt"
)

type Outcome string

const (
	Executed Outcome = "executed"
	Skipped  Outcome = "skipped"
	Errored  Outcome = "errored"
)

const maxSteps, maxPayload = 256, 1 << 20

var ErrDefinition = errors.New("invalid workflow definition")

type Step interface {
	stepType() StepType
	execute(context.Context, *Engine, map[string]any) (bool, error)
}

type Condition struct {
	Expression string `json:"expression"`
}

type Action struct {
	Name   string         `json:"action"`
	Params map[string]any `json:"params,omitempty"`
	Output string         `json:"output,omitempty"`
}

type Delay struct {
	Milliseconds int64 `json:"ms"`
}

type HTTP struct {
	URL     string            `json:"url"`
	Method  string            `json:"method,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Params  map[string]any    `json:"params,omitempty"`
	Body    any               `json:"body,omitempty"`
	Output  string            `json:"output,omitempty"`
}

type AIPrompt struct {
	Prompt string `json:"prompt"`
	Output string `json:"output"`
}

func (Condition) stepType() StepType { return ConditionType }
func (Action) stepType() StepType    { return ActionType }
func (Delay) stepType() StepType     { return DelayType }
func (HTTP) stepType() StepType      { return HTTPType }
func (AIPrompt) stepType() StepType  { return AIPromptType }

type Definition struct {
	Trigger      string         `json:"trigger"`
	TriggerInput map[string]any `json:"triggerInput,omitempty"`
	Steps        []Step         `json:"steps"`
}

type Trace struct {
	Index   int      `json:"index"`
	Type    StepType `json:"type"`
	Outcome Outcome  `json:"outcome"`
	Error   string   `json:"error,omitempty"`
}

type Run struct {
	OK      bool           `json:"ok"`
	Context map[string]any `json:"context"`
	Trace   []Trace        `json:"trace"`
}

type Trigger func(context.Context, map[string]any) (map[string]any, error)
type Handler func(context.Context, map[string]any) (any, error)

type Options struct {
	Triggers  map[string]Trigger
	Actions   map[string]Handler
	Evaluator ConditionEvaluator
	Registry  *bond.Registry
	Chat      ai.Provider
	HTTP      httpclient.Client
	// HTTPOrigins are deployment-approved HTTPS origins. Local HTTP origins
	// may be listed explicitly for tests and local integrations.
	HTTPOrigins []string
	RunTimeout  time.Duration
	MaxDelay    time.Duration
}

type Engine struct {
	triggers map[string]Trigger
	actions  map[string]Handler
	evaluate ConditionEvaluator
	chat     aicompose.Source
	registry *bond.Registry
	http     httpclient.Client
	origins  map[string]struct{}
	timeout  time.Duration
	maxDelay time.Duration
}

func New(options Options) (*Engine, error) {
	if options.RunTimeout < 0 || options.MaxDelay < 0 {
		return nil, ErrDefinition
	}
	if options.RunTimeout == 0 {
		options.RunTimeout = 2 * time.Minute
	}
	if options.MaxDelay == 0 {
		options.MaxDelay = time.Minute
	}
	if options.Evaluator == nil {
		options.Evaluator = SafeEvaluateCondition
	}
	origins := make(map[string]struct{}, len(options.HTTPOrigins))
	for _, address := range options.HTTPOrigins {
		target, err := url.Parse(address)
		if err != nil || target.Path != "" && target.Path != "/" || target.RawQuery != "" || target.ForceQuery {
			return nil, ErrDefinition
		}
		key := origin(target)
		if key == "" {
			return nil, ErrDefinition
		}
		origins[key] = struct{}{}
	}
	return &Engine{triggers: maps.Clone(options.Triggers), actions: maps.Clone(options.Actions), evaluate: options.Evaluator,
		chat: aicompose.Source{Registry: options.Registry, Chat: options.Chat}, registry: options.Registry,
		http: options.HTTP, origins: origins, timeout: options.RunTimeout, maxDelay: options.MaxDelay}, nil
}

func origin(target *url.URL) string {
	if target.User != nil || target.Fragment != "" || target.Hostname() == "" {
		return ""
	}
	host, port := strings.ToLower(target.Hostname()), target.Port()
	switch target.Scheme {
	case "https":
		if port == "" {
			port = "443"
		}
	case "http":
		if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return ""
		}
		if port == "" {
			port = "80"
		}
	default:
		return ""
	}
	return target.Scheme + "://" + net.JoinHostPort(host, port)
}

func (engine *Engine) Execute(ctx context.Context, workflow Definition) Run {
	ctx, cancel := context.WithTimeout(ctx, engine.timeout)
	defer cancel()
	result := Run{Context: map[string]any{}, Trace: []Trace{}}
	trigger := engine.triggers[workflow.Trigger]
	if trigger == nil {
		result.Trace = append(result.Trace, failure(-1, ConditionType, "unknown trigger"))
		return result
	}
	if len(workflow.Steps) > maxSteps {
		result.Trace = append(result.Trace, failure(-1, ConditionType, ErrDefinition.Error()))
		return result
	}
	input, err := copyValue(workflow.TriggerInput)
	if err != nil {
		result.Trace = append(result.Trace, failure(-1, ConditionType, ErrDefinition.Error()))
		return result
	}
	if input != nil {
		result.Context = input.(map[string]any)
	}
	if ctx.Err() != nil {
		result.Trace = append(result.Trace, failure(-1, ConditionType, ctx.Err().Error()))
		return result
	}
	working, err := copyValue(result.Context)
	if err != nil {
		result.Trace = append(result.Trace, failure(-1, ConditionType, ErrDefinition.Error()))
		return result
	}
	triggerContext := working.(map[string]any)
	output, triggerErr := trigger(ctx, triggerContext)
	if ctx.Err() != nil {
		result.Trace = append(result.Trace, failure(-1, ConditionType, ctx.Err().Error()))
		return result
	}
	if triggerErr == nil {
		for key, value := range output {
			if allowedKey(key) {
				triggerContext[key] = value
			}
		}
	}
	working, err = copyValue(triggerContext)
	if err != nil {
		result.Trace = append(result.Trace, failure(-1, ConditionType, "invalid trigger output"))
		return result
	}
	result.Context = working.(map[string]any)
	if triggerErr != nil {
		result.Trace = append(result.Trace, failure(-1, ConditionType, "trigger failed"))
		return result
	}
	for index, step := range workflow.Steps {
		kind := kindOf(step)
		if kind == "" {
			result.Trace = append(result.Trace, failure(index, ConditionType, "unsupported workflow step"))
			return result
		}
		if ctx.Err() != nil {
			result.Trace = append(result.Trace, failure(index, kind, ctx.Err().Error()))
			return result
		}
		keepGoing, err := step.execute(ctx, engine, result.Context)
		if ctx.Err() != nil {
			result.Trace = append(result.Trace, failure(index, kind, ctx.Err().Error()))
			return result
		}
		if err != nil {
			result.Trace = append(result.Trace, failure(index, kind, err.Error()))
			return result
		}
		if !keepGoing {
			result.OK = true
			result.Trace = append(result.Trace, Trace{Index: index, Type: kind, Outcome: Skipped})
			return result
		}
		result.Trace = append(result.Trace, Trace{Index: index, Type: kind, Outcome: Executed})
	}
	result.OK = true
	return result
}

func failure(index int, kind StepType, reason string) Trace {
	return Trace{Index: index, Type: kind, Outcome: Errored, Error: reason}
}

func kindOf(step Step) StepType {
	switch value := step.(type) {
	case nil:
		return ""
	case *Condition:
		if value == nil {
			return ""
		}
	case *Action:
		if value == nil {
			return ""
		}
	case *Delay:
		if value == nil {
			return ""
		}
	case *HTTP:
		if value == nil {
			return ""
		}
	case *AIPrompt:
		if value == nil {
			return ""
		}
	}
	return step.stepType()
}

func (step Condition) execute(_ context.Context, engine *Engine, values map[string]any) (bool, error) {
	return engine.evaluate(step.Expression, values), nil
}

func (step Delay) execute(ctx context.Context, engine *Engine, _ map[string]any) (bool, error) {
	if step.Milliseconds < 0 || step.Milliseconds > engine.maxDelay.Milliseconds() {
		return false, ErrDefinition
	}
	if step.Milliseconds == 0 {
		return true, nil
	}
	timer := time.NewTimer(time.Duration(step.Milliseconds) * time.Millisecond)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

func (step Action) execute(ctx context.Context, engine *Engine, values map[string]any) (bool, error) {
	handler := engine.actions[step.Name]
	if handler == nil {
		return false, errors.New("unknown action")
	}
	if step.Output != "" && !validPath(step.Output) {
		return false, ErrDefinition
	}
	input, err := copyValue(step.Params)
	if err != nil {
		return false, ErrDefinition
	}
	params := make(map[string]any)
	if input != nil {
		budget := templateBudget{remaining: maxPayload}
		resolved, err := budget.resolve(input, values)
		if err != nil {
			return false, err
		}
		params = resolved.(map[string]any)
	}
	output, err := handler(ctx, params)
	if err != nil {
		return false, errors.New("action failed")
	}
	return true, write(values, step.Output, output)
}

func (step AIPrompt) execute(ctx context.Context, engine *Engine, values map[string]any) (bool, error) {
	if !validPath(step.Output) {
		return false, ErrDefinition
	}
	budget := templateBudget{remaining: maxPayload}
	prompt, err := budget.resolveString(step.Prompt, values)
	if err != nil || strings.TrimSpace(prompt) == "" {
		return false, ErrDefinition
	}
	provider, err := engine.chat.Resolve("")
	if err != nil {
		return false, errors.New("AI provider is not configured")
	}
	text, _, err := aicompose.Complete(ctx, provider, ai.Chat{Messages: []ai.Message{aicompose.Message(ai.User, prompt)}})
	if err != nil {
		return false, errors.New("AI prompt failed")
	}
	return true, write(values, step.Output, text)
}

var headerName = regexp.MustCompile(`^[!#$%&'*+.^_` + "`" + `|~0-9A-Za-z-]+$`)

func (step HTTP) execute(ctx context.Context, engine *Engine, values map[string]any) (bool, error) {
	if step.Output != "" && !validPath(step.Output) {
		return false, ErrDefinition
	}
	addressBudget := templateBudget{remaining: 8192}
	address, err := addressBudget.resolveString(step.URL, values)
	if err != nil {
		return false, err
	}
	target, err := url.Parse(address)
	if err != nil || strings.ContainsAny(address, "\\\r\n\x00") {
		return false, ErrDefinition
	}
	if _, approved := engine.origins[origin(target)]; !approved {
		return false, errors.New("HTTP origin is not approved")
	}
	client := engine.http
	if client == nil && engine.registry != nil {
		client, _ = bond.Get[httpclient.Client](engine.registry, httpclient.Category)
	}
	if client == nil {
		return false, errors.New("HTTP provider is not configured")
	}
	method := step.Method
	switch method {
	case "":
		method = http.MethodGet
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions:
	default:
		return false, ErrDefinition
	}
	budget := templateBudget{remaining: maxPayload}
	header := make(http.Header, len(step.Headers))
	for key, source := range step.Headers {
		resolved, err := budget.resolveString(source, values)
		if err != nil || !budget.claim(len(key)) || !headerName.MatchString(key) || len(resolved) > 8192 || strings.ContainsAny(resolved, "\x00\r\n") {
			return false, ErrDefinition
		}
		switch strings.ToLower(key) {
		case "host", "connection", "content-length", "transfer-encoding", "proxy-authorization":
			return false, ErrDefinition
		}
		header.Set(key, resolved)
	}
	query := make(url.Values, len(step.Params))
	for name, source := range step.Params {
		value, err := budget.resolve(source, values)
		if err != nil || !budget.claim(len(name)) {
			return false, ErrDefinition
		}
		switch value.(type) {
		case nil:
			continue
		case string, bool:
		default:
			if _, ok := number(value); !ok {
				return false, ErrDefinition
			}
		}
		query.Set(name, asString(value))
	}
	body, err := copyValue(step.Body)
	if err != nil {
		return false, ErrDefinition
	}
	body, err = budget.resolve(body, values)
	if err != nil {
		return false, err
	}
	response, err := client.Do(ctx, httpclient.Request{Method: method, URL: address, Query: query, Header: header,
		Body: body, Timeout: 20 * time.Second})
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if response.Status >= 300 && response.Status <= 599 {
		return false, fmt.Errorf("HTTP provider returned status %d", response.Status)
	}
	if err != nil || response.Status < 200 || response.Status >= 300 || len(response.Body) > maxPayload {
		return false, errors.New("HTTP provider request failed")
	}
	if step.Output == "" {
		return true, nil
	}
	var data any
	if len(response.Body) != 0 {
		data = string(response.Body)
		if strings.Contains(strings.ToLower(response.Header.Get("Content-Type")), "json") {
			if err := readJSON(response.Body, &data); err != nil {
				return false, errors.New("HTTP provider returned invalid JSON")
			}
		}
	}
	responseHeaders := make(map[string]string, len(response.Header))
	for key, entries := range response.Header {
		key = strings.ToLower(key)
		switch key {
		case "authorization", "proxy-authorization", "set-cookie", "cookie":
		default:
			responseHeaders[key] = strings.Join(entries, ", ")
		}
	}
	statusText := response.StatusText
	if statusText == "" {
		statusText = http.StatusText(response.Status)
	}
	return true, write(values, step.Output, map[string]any{"status": response.Status, "statusText": statusText,
		"headers": responseHeaders, "data": data})
}

var placeholder = regexp.MustCompile(`\$\{\$\.([^}]+)\}`)

type templateBudget struct{ remaining int }

func (budget *templateBudget) claim(size int) bool {
	if size > budget.remaining {
		return false
	}
	budget.remaining -= size
	return true
}

func (budget *templateBudget) resolveString(text string, values map[string]any) (string, error) {
	if len(text) > maxPayload {
		return "", ErrDefinition
	}
	var result strings.Builder
	for {
		match := placeholder.FindStringSubmatchIndex(text)
		if match == nil {
			if !budget.claim(len(text)) {
				return "", ErrDefinition
			}
			result.WriteString(text)
			return result.String(), nil
		}
		if !budget.claim(match[0]) {
			return "", ErrDefinition
		}
		result.WriteString(text[:match[0]])
		var current any = values
		for key := range strings.SplitSeq(text[match[2]:match[3]], ".") {
			switch current.(type) {
			case map[string]any, []any:
				current = member(current, key)
			default:
				current = undefined
			}
		}
		if current != nil && current != undefined {
			value := asString(current)
			if !budget.claim(len(value)) {
				return "", ErrDefinition
			}
			result.WriteString(value)
		}
		text = text[match[1]:]
	}
}

func (budget *templateBudget) resolve(data any, values map[string]any) (any, error) {
	switch source := data.(type) {
	case string:
		return budget.resolveString(source, values)
	case []any:
		if !budget.claim(len(source)) {
			return nil, ErrDefinition
		}
		out := make([]any, len(source))
		for index, item := range source {
			resolved, err := budget.resolve(item, values)
			if err != nil {
				return nil, err
			}
			out[index] = resolved
		}
		return out, nil
	case map[string]any:
		out := make(map[string]any, len(source))
		for key, value := range source {
			if !allowedKey(key) {
				continue
			}
			if !budget.claim(len(key) + 1) {
				return nil, ErrDefinition
			}
			resolved, err := budget.resolve(value, values)
			if err != nil {
				return nil, err
			}
			out[key] = resolved
		}
		return out, nil
	default:
		if !budget.claim(len(asString(data))) {
			return nil, ErrDefinition
		}
		return data, nil
	}
}

func validPath(path string) bool {
	if len(path) > 1024 {
		return false
	}
	for _, key := range strings.Split(path, ".") {
		if !allowedKey(key) || strings.ContainsAny(key, "\x00\r\n") {
			return false
		}
	}
	return true
}

func write(values map[string]any, path string, output any) error {
	if path == "" {
		return nil
	}
	if !validPath(path) {
		return ErrDefinition
	}
	data, err := copyValue(output)
	if err != nil {
		return errors.New("invalid workflow step output")
	}
	keys := strings.Split(path, ".")
	updated := maps.Clone(values)
	parent := updated
	for _, key := range keys[:len(keys)-1] {
		original, _ := parent[key].(map[string]any)
		child := maps.Clone(original)
		if child == nil {
			child = make(map[string]any)
		}
		parent[key], parent = child, child
	}
	parent[keys[len(keys)-1]] = data
	if serialized, err := json.Marshal(updated); err != nil || len(serialized) > maxPayload {
		return errors.New("workflow context exceeds the size limit")
	}
	values[keys[0]] = updated[keys[0]]
	return nil
}

func readJSON(raw []byte, into any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(into); err != nil || !json.Valid(raw) {
		return ErrDefinition
	}
	return nil
}

func copyValue(value any) (any, error) {
	if value == nil {
		return nil, nil
	}
	encoded, err := json.Marshal(value)
	if err != nil || len(encoded) > maxPayload {
		return nil, ErrDefinition
	}
	var data any
	if err := readJSON(encoded, &data); err != nil {
		return nil, err
	}
	return data, nil
}
