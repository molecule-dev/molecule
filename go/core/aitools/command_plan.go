package aitools

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const commandPlanHeader = "# mol-command-plan-v1 "
const commandPlanLimit = 1 << 20
const commandLogTruncated = "__MOL_COMMAND_LOG_TRUNCATED__"

var commandPlanID = regexp.MustCompile(`^[a-f0-9-]{36}$`)
var ErrCommandPlan = errors.New("ai tools: invalid command plan")

// PlannedCommand describes an already-prepared step in execution order.
type PlannedCommand struct {
	ID      string `json:"id"`
	Command string `json:"command"`
}

type CommandPlanStep struct {
	PlannedCommand
	StartMarker string `json:"startMarker"`
	EndMarker   string `json:"endMarker"`
}

// CommandPlan describes a wrapper for diagnostics. The descriptor is not proof of execution.
type CommandPlan struct {
	ID    string            `json:"id"`
	Steps []CommandPlanStep `json:"steps"`
}

func NewCommandPlan(commands []PlannedCommand) CommandPlan {
	plan := CommandPlan{ID: uuid.New(), Steps: make([]CommandPlanStep, len(commands))}
	for index, step := range commands {
		start, end := commandMarkers(plan.ID, index)
		plan.Steps[index] = CommandPlanStep{step, start, end}
	}
	return plan
}

func commandMarkers(id string, index int) (start, end string) {
	prefix := fmt.Sprintf("__MOL_COMMAND_STEP_%s_%d_", id, index)
	return prefix + "START__", prefix + "END__"
}

func (p CommandPlan) valid() bool {
	if !commandPlanID.MatchString(p.ID) || len(p.Steps) == 0 {
		return false
	}
	for index, step := range p.Steps {
		start, end := commandMarkers(p.ID, index)
		if step.StartMarker != start || step.EndMarker != end {
			return false
		}
	}
	return true
}

// CommandWithPlan places the plan in a passive comment shared with the TypeScript launcher.
func CommandWithPlan(command string, plan CommandPlan) (string, error) {
	if !plan.valid() {
		return "", ErrCommandPlan
	}
	data, err := json.Marshal(plan)
	if err != nil || len(data) > commandPlanLimit {
		return "", ErrCommandPlan
	}
	var buffer bytes.Buffer
	compressed := gzip.NewWriter(&buffer)
	_, writeErr := compressed.Write(data)
	closeErr := compressed.Close()
	if writeErr != nil || closeErr != nil || len(commandPlanHeader)+base64.StdEncoding.EncodedLen(buffer.Len()) > commandPlanLimit {
		return "", ErrCommandPlan
	}
	return commandPlanHeader + base64.StdEncoding.EncodeToString(buffer.Bytes()) + "\n" + command, nil
}

// ParseCommandPlan accepts bounded descriptors with the expected per-step markers.
func ParseCommandPlan(command string) (CommandPlan, bool) {
	for line := range strings.SplitSeq(command, "\n") {
		if payload, found := strings.CutPrefix(line, commandPlanHeader); found {
			if len(line) > commandPlanLimit {
				break
			}
			return decodeCommandPlan(payload)
		}
	}
	return CommandPlan{}, false
}

func decodeCommandPlan(payload string) (CommandPlan, bool) {
	reader, err := gzip.NewReader(base64.NewDecoder(base64.StdEncoding, strings.NewReader(payload)))
	if err != nil {
		return CommandPlan{}, false
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, commandPlanLimit+1))
	if err != nil || len(data) > commandPlanLimit {
		return CommandPlan{}, false
	}
	// Pointers distinguish a missing/null string field from a valid empty string.
	var wire struct {
		ID    string `json:"id"`
		Steps []struct {
			ID          *string `json:"id"`
			Command     *string `json:"command"`
			StartMarker string  `json:"startMarker"`
			EndMarker   string  `json:"endMarker"`
		} `json:"steps"`
	}
	if json.Unmarshal(data, &wire) != nil {
		return CommandPlan{}, false
	}
	plan := CommandPlan{ID: wire.ID, Steps: make([]CommandPlanStep, len(wire.Steps))}
	for index, step := range wire.Steps {
		if step.ID == nil || step.Command == nil {
			return CommandPlan{}, false
		}
		plan.Steps[index] = CommandPlanStep{PlannedCommand{*step.ID, *step.Command}, step.StartMarker, step.EndMarker}
	}
	if !plan.valid() {
		return CommandPlan{}, false
	}
	return plan, true
}

func LogicalCommandText(command string) string {
	plan, valid := ParseCommandPlan(command)
	if !valid {
		return command
	}
	steps := make([]string, len(plan.Steps))
	for index, step := range plan.Steps {
		steps[index] = step.Command
	}
	return strings.Join(steps, ";\n")
}

type CommandStep struct {
	Command  string `json:"command"`
	Output   string `json:"output"`
	Complete bool   `json:"complete"`
	StepKey  string `json:"stepKey,omitempty"`
}

// CommandStepView restricts diagnostics to the latest active step in the log.
func CommandStepView(command, output string) CommandStep {
	plan, valid := ParseCommandPlan(command)
	if !valid {
		return CommandStep{Command: command, Output: output, Complete: true}
	}
	markers := make(map[string]*CommandPlanStep, len(plan.Steps)*2)
	for index := range plan.Steps {
		step := &plan.Steps[index]
		markers[step.StartMarker] = step
		markers[step.EndMarker] = nil
	}
	var active *CommandPlanStep
	start, offset := 0, 0
	for line := range strings.SplitSeq(output, "\n") {
		offset += len(line) + 1
		if step, found := markers[line]; found {
			active, start = step, min(offset, len(output))
		}
	}
	if active == nil {
		return CommandStep{Complete: true}
	}
	text := output[start:]
	return CommandStep{Command: active.Command, StepKey: active.StartMarker,
		Output: strings.Replace(text, commandLogTruncated+"\n", "", 1), Complete: !strings.HasPrefix(text, commandLogTruncated)}
}

// ReadCommandPlanLog retains the latest step boundary and a bounded log tail.
// It accepts long lines without buffering their full contents.
func ReadCommandPlanLog(plan CommandPlan, input io.Reader, limit int) (string, error) {
	if !plan.valid() || limit < 1 || limit > commandPlanLimit {
		return "", ErrCommandPlan
	}
	markers := make(map[string]struct{}, len(plan.Steps)*2)
	for _, step := range plan.Steps {
		markers[step.StartMarker] = struct{}{}
		markers[step.EndMarker] = struct{}{}
	}
	reader := bufio.NewReader(input)
	var tail bytes.Buffer
	var marker string
	var truncated, continuation bool
	for {
		part, err := reader.ReadSlice('\n')
		if err != nil && err != io.EOF && !errors.Is(err, bufio.ErrBufferFull) {
			return "", err
		}
		if len(part) == 0 && err == io.EOF && !continuation {
			break
		}
		continued := errors.Is(err, bufio.ErrBufferFull)
		line := string(bytes.TrimSuffix(part, []byte{'\n'}))
		if _, boundary := markers[line]; boundary && !continuation && !continued {
			marker, truncated = line, false
			tail.Reset()
		} else if marker != "" {
			tail.Write(part)
			if err == io.EOF {
				tail.WriteByte('\n')
			}
			if surplus := tail.Len() - limit; surplus > 0 {
				tail.Next(surplus)
				truncated = true
			}
		}
		continuation = continued
		if err == io.EOF {
			break
		}
	}
	if marker == "" {
		return "", nil
	}
	prefix := marker + "\n"
	if truncated {
		prefix += commandLogTruncated + "\n"
	}
	return prefix + tail.String(), nil
}
